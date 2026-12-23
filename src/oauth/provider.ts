import { createHash } from 'node:crypto';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { isJlrError } from '../jlr/errors.js';
import { JlrSession } from '../jlr/session.js';
import type { DeviceAuthorization, JlrAuth, JlrTokens } from '../jlr/types.js';
import type { Logger } from '../util/logger.js';
import { sendPassphrasePage } from './loginPage.js';
import { fingerprint, randomId, type TokenSealer } from './sealer.js';

const CODE_TTL_SECONDS = 60;
const REQUEST_TTL_SECONDS = 15 * 60;
const MAX_REDIRECT_URIS = 5;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Our access tokens end this long before JLR's, so clients refresh before JLR says no. */
const ACCESS_MARGIN_SECONDS = 60;
const MIN_ACCESS_SECONDS = 30;
/** Leaves the sealed request room in the sign-in form's fields. */
const MAX_STATE_BYTES = 2048;
/** A refresh token presented again within this window gets the same answer (see #refreshes). */
const REFRESH_REPLAY_MS = 5 * 60 * 1000;

// Payloads inside sealed tokens. Short keys keep the tokens small.
const ClientPayload = z.object({
  r: z.array(z.string()).min(1),
  n: z.string().optional(),
  iat: z.number(),
});
const RequestPayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  st: z.string().optional(),
  n: z.string().optional(),
  exp: z.number(),
});
// A started device-code sign-in: the authorization request plus JLR's device code
// and the PKCE verifier that goes with it.
const DevicePayload = RequestPayload.extend({
  dc: z.string(),
  cv: z.string(),
  uc: z.string(),
  url: z.string(),
  iv: z.number(),
});
// `id` names a finished sign-in held in memory (see #signIns): JLR's tokens are too long for a URL.
const CodePayload = z.object({
  cid: z.string(),
  r: z.string(),
  cc: z.string(),
  id: z.string(),
  exp: z.number(),
});
// `v`: the allowed VIN. `at`: JLR access token. `c`: the data categories it covers. `rt`: JLR refresh token.
const AccessPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  exp: z.number(),
  v: z.string().min(1),
  at: z.string().min(1),
  c: z.array(z.string()),
});
const RefreshPayload = z.object({
  cid: z.string(),
  n: z.string().optional(),
  exp: z.number(),
  v: z.string().min(1),
  rt: z.string().min(1),
});

export type AuthorizationRequest = z.infer<typeof RequestPayload>;
export type DeviceSignIn = z.infer<typeof DevicePayload>;

/**
 * How long an approved sign-in waits to be exchanged, so a browser that lost the answer can ask
 * again. Each time it gets a fresh code for the same sign-in, which can be redeemed only once.
 */
export const SIGN_IN_REPLAY_MS = 5 * 60 * 1000;

/** Tokens as issued, with the end of the access token (seconds since epoch). */
interface Issued {
  tokens: OAuthTokens;
  accessExp: number;
}

/** A finished JLR sign-in, ready to be exchanged for our tokens. */
export interface SignedIn {
  /** The allowed VIN, which JLR's token was checked to cover. */
  vin: string;
  tokens: JlrTokens;
  /** When JLR issued the tokens (ms since epoch). */
  issuedAt: number;
}

export interface JlrOAuthProviderOptions {
  sealer: TokenSealer;
  /** The MCP endpoint URL. Tokens are only for this resource. */
  resource: URL;
  /** Exact non-loopback redirect URIs clients may register. */
  redirectUris: readonly string[];
  jlrAuth: JlrAuth;
  /** True if this vehicle may be read through the server (the ALLOWED_VIN check). */
  isAllowed: (vin: string) => boolean;
  logger: Logger;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  now?: () => number;
}

/**
 * A stateless OAuth 2.1 authorization server for the MCP SDK's `mcpAuthRouter`.
 *
 * Nothing is stored on disk. A registered client's id is its own sealed metadata, and tokens are
 * sealed envelopes. Our access token carries JLR's access token, and expires just before it; our
 * refresh token carries JLR's refresh token. JLR's refresh tokens are treated as single-use (the
 * sources differ on whether they rotate), so every refresh here does exactly one JLR refresh and
 * hands the client the new pair.
 */
export class JlrOAuthProvider implements OAuthServerProvider {
  readonly #sealer: TokenSealer;
  readonly #resource: string;
  readonly #redirectUris: readonly string[];
  readonly #jlrAuth: JlrAuth;
  readonly #isAllowed: (vin: string) => boolean;
  readonly #logger: Logger;
  readonly #accessTtl: number;
  readonly #refreshTtl: number;
  readonly #now: () => number;
  /**
   * Finished sign-ins waiting for the client to exchange its code, by random id. Holds JLR's
   * tokens for at most a few minutes, in memory: a restart in between means signing in again.
   */
  readonly #signIns = new Map<string, { until: number; signedIn: SignedIn }>();
  /**
   * Refreshes in flight or just finished, by a hash of the presented refresh token. Clients do
   * race refreshes (two conversations, a retried request); without this the second would send
   * JLR a refresh token the first already spent, and the sign-in would end. Holds the issued
   * tokens for at most a few minutes, in memory.
   */
  readonly #refreshes = new Map<string, { until: number; result: Promise<Issued> }>();

  constructor(options: JlrOAuthProviderOptions) {
    this.#sealer = options.sealer;
    this.#resource = options.resource.href;
    this.#redirectUris = options.redirectUris;
    this.#jlrAuth = options.jlrAuth;
    this.#isAllowed = options.isAllowed;
    this.#logger = options.logger;
    this.#accessTtl = options.accessTokenTtlSeconds;
    this.#refreshTtl = options.refreshTokenTtlSeconds;
    this.#now = options.now ?? Date.now;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.#client(clientId),
      registerClient: (client) => {
        const uris = client.redirect_uris;
        if (uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
          throw new InvalidClientMetadataError(`Register 1 to ${MAX_REDIRECT_URIS} redirect_uris`);
        }
        for (const uri of uris) {
          if (!this.isAllowedRedirectUri(uri)) {
            throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri.slice(0, 200)}`);
          }
        }
        const name = client.client_name?.slice(0, 100);
        const iat = this.#seconds();
        const clientId = this.#sealer.seal('client', { r: uris, n: name, iat });
        // Every client is public: PKCE protects the code, and a secret derived from a stateless
        // id would protect nothing.
        return this.#clientInfo(clientId, { r: uris, n: name, iat });
      },
    };
  }

  /** Claude's hosted callback (and any configured extras) exactly, or any loopback port/path. */
  isAllowedRedirectUri(uri: string): boolean {
    if (this.#redirectUris.includes(uri)) return true;
    if (uri.length > 512 || !URL.canParse(uri)) return false;
    const url = new URL(uri);
    return (
      url.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(url.hostname) &&
      url.username === '' &&
      url.password === '' &&
      url.hash === ''
    );
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.#checkResource(params.resource);
    if (params.codeChallenge.length < 43 || params.codeChallenge.length > 128) {
      throw new InvalidRequestError('code_challenge must be an S256 challenge');
    }
    // It has to come back unchanged, so one that's too long is refused, never shortened.
    if (Buffer.byteLength(params.state ?? '') > MAX_STATE_BYTES) {
      throw new InvalidRequestError(`state must be at most ${MAX_STATE_BYTES} bytes`);
    }
    const request: AuthorizationRequest = {
      cid: fingerprint(client.client_id),
      r: params.redirectUri,
      cc: params.codeChallenge,
      st: params.state,
      n: client.client_name,
      exp: this.#seconds() + REQUEST_TTL_SECONDS,
    };
    sendPassphrasePage(res, 200, {
      request: this.#sealer.seal('request', request),
      redirectUri: request.r,
      clientName: request.n,
    });
    return Promise.resolve();
  }

  /** The pending authorization behind a sign-in form, or undefined if forged or expired. */
  openRequest(sealed: string): AuthorizationRequest | undefined {
    const parsed = RequestPayload.safeParse(this.#sealer.open('request', sealed));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return parsed.data;
  }

  /** Seal a started JLR device sign-in. It lives as long as JLR's device code. */
  sealDevice(request: AuthorizationRequest, device: DeviceAuthorization): string {
    const payload: DeviceSignIn = {
      ...request,
      exp: Math.min(request.exp, this.#seconds() + device.expiresInSeconds),
      dc: device.deviceCode,
      cv: device.codeVerifier,
      uc: device.userCode,
      url: device.verificationUrl,
      iv: device.intervalSeconds,
    };
    return this.#sealer.seal('device', payload);
  }

  /** A started device sign-in, or undefined if forged. Check `exp` yourself. */
  openDevice(sealed: string): DeviceSignIn | undefined {
    const parsed = DevicePayload.safeParse(this.#sealer.open('device', sealed));
    return parsed.success ? parsed.data : undefined;
  }

  /** Hold a finished sign-in until its code is exchanged. Returns the id for `issueCode`. */
  holdSignIn(signedIn: SignedIn): string {
    this.#sweep();
    const id = randomId();
    this.#signIns.set(id, { until: this.#now() + SIGN_IN_REPLAY_MS, signedIn });
    return id;
  }

  /**
   * The redirect URL carrying a fresh authorization code for a held sign-in. May be called again
   * for the same sign-in: the code that got lost may have expired since.
   */
  issueCode(request: AuthorizationRequest, signInId: string, issuer: string): string {
    const code = this.#sealer.seal('code', {
      cid: request.cid,
      r: request.r,
      cc: request.cc,
      id: signInId,
      exp: this.#seconds() + CODE_TTL_SECONDS,
    } satisfies z.infer<typeof CodePayload>);
    const url = new URL(request.r);
    url.searchParams.set('code', code);
    if (request.st !== undefined) url.searchParams.set('state', request.st);
    url.searchParams.set('iss', issuer);
    return url.href;
  }

  challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return Promise.resolve(this.#openCode(client, authorizationCode).cc);
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = this.#openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.r) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    this.#checkResource(resource);
    this.#sweep();
    const held = this.#signIns.get(code.id);
    // Gone: already exchanged (with this code or another for the same sign-in), or the server
    // restarted since.
    if (held === undefined) {
      throw new InvalidGrantError('Authorization code has already been used or has expired');
    }
    this.#signIns.delete(code.id);
    const { vin, tokens, issuedAt } = held.signedIn;
    return Promise.resolve(
      this.#issueTokens(code.cid, client.client_name, vin, tokens, Math.floor(issuedAt / 1000))
        .tokens,
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const parsed = RefreshPayload.safeParse(this.#sealer.open('refresh', refreshToken));
    if (!parsed.success) throw new InvalidGrantError('Invalid refresh token');
    const token = parsed.data;
    if (token.exp <= this.#seconds()) throw new InvalidGrantError('Refresh token has expired');
    if (token.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Refresh token was issued to another client');
    }
    this.#checkResource(resource);

    // Changing ALLOWED_VIN ends sign-ins for the old vehicle at the next refresh.
    if (!this.#isAllowed(token.v)) {
      auditAuth(this.#logger, 'not_allowed', { client: token.cid });
      throw new InvalidGrantError('This vehicle is not allowed on this server');
    }

    const key = createHash('sha256').update(refreshToken).digest('base64url');
    this.#sweep();
    const pending = this.#refreshes.get(key);
    if (pending !== undefined) {
      this.#logger.info('oauth refresh repeated; reusing the result', { client: token.cid });
      const { tokens, accessExp } = await pending.result;
      // Count from now. One that has ended still carries the refresh token the client needs next.
      return { ...tokens, expires_in: this.#secondsUntil(accessExp) };
    }
    const result = this.#refresh(token, client.client_name);
    this.#refreshes.set(key, { until: this.#now() + REFRESH_REPLAY_MS, result });
    // A failure isn't worth repeating: let the next attempt ask JLR again.
    result.catch(() => this.#refreshes.delete(key));
    return (await result).tokens;
  }

  async #refresh(token: z.infer<typeof RefreshPayload>, name: string | undefined): Promise<Issued> {
    let tokens: JlrTokens;
    try {
      tokens = await this.#jlrAuth.refresh(token.rt);
    } catch (error) {
      if (isJlrError(error, 'auth')) {
        auditAuth(this.#logger, 'refresh_failed', { client: token.cid });
        throw new InvalidGrantError(
          'JLR ended this sign-in. Reconnect this server and approve the sign-in with JLR again.',
        );
      }
      this.#logger.error('oauth refresh could not reach JLR', { error });
      throw new ServerError('Could not reach JLR to refresh the sign-in. Try again.');
    }
    // The vehicle can leave the credential at data.jlr.com after sign-in.
    if (!tokens.vins.some((vin) => this.#isAllowed(vin))) {
      auditAuth(this.#logger, 'not_allowed', { client: token.cid });
      throw new InvalidGrantError('JLR no longer gives this sign-in access to the vehicle');
    }
    auditAuth(this.#logger, 'refresh', { client: token.cid });
    return this.#issueTokens(token.cid, name, token.v, tokens, this.#seconds());
  }

  /** The vehicle session carried by a valid access token for this resource, or undefined. */
  sessionForAccessToken(token: string): JlrSession | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) return undefined;
    return new JlrSession(parsed.data.at, parsed.data.v, parsed.data.c);
  }

  /**
   * Which registered client holds this access token, for the audit log: the short fingerprint of
   * its (long, sealed) client id that tokens already carry, and the name it registered with.
   */
  clientForAccessToken(token: string): { id: string; name?: string } | undefined {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success) return undefined;
    const { cid, n } = parsed.data;
    return { id: cid, ...(n === undefined ? {} : { name: n }) };
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const parsed = AccessPayload.safeParse(this.#sealer.open('access', token));
    if (!parsed.success || parsed.data.exp <= this.#seconds()) {
      throw new InvalidTokenError('Invalid or expired access token');
    }
    return Promise.resolve({
      token,
      clientId: parsed.data.cid,
      scopes: [],
      expiresAt: parsed.data.exp,
      resource: new URL(this.#resource),
    });
  }

  #issueTokens(
    cid: string,
    name: string | undefined,
    vin: string,
    jlr: JlrTokens,
    jlrIssuedAt: number,
  ): Issued {
    const now = this.#seconds();
    const jlrAccessExp = jlrIssuedAt + jlr.expiresInSeconds;
    // Never past JLR's own end: a client refreshes an ended token by itself, but an ended JLR
    // token inside a live one would send the user back to sign in.
    const accessExp = Math.min(
      jlrAccessExp,
      Math.max(
        now + MIN_ACCESS_SECONDS,
        Math.min(now + this.#accessTtl, jlrAccessExp - ACCESS_MARGIN_SECONDS),
      ),
    );
    // JLR documents 14 days; accounts have been seen with no expiry (reported as absent or 0).
    const jlrRefreshTtl = jlr.refreshExpiresInSeconds ?? 0;
    const refreshExp = Math.min(
      now + this.#refreshTtl,
      jlrRefreshTtl > 0 ? jlrIssuedAt + jlrRefreshTtl : Number.POSITIVE_INFINITY,
    );
    const n = name?.slice(0, 100);
    const tokens: OAuthTokens = {
      access_token: this.#sealer.seal('access', {
        cid,
        n,
        exp: accessExp,
        v: vin,
        at: jlr.accessToken,
        c: [...jlr.categories],
      } satisfies z.infer<typeof AccessPayload>),
      token_type: 'Bearer',
      expires_in: this.#secondsUntil(accessExp),
      refresh_token: this.#sealer.seal('refresh', {
        cid,
        n,
        exp: refreshExp,
        v: vin,
        rt: jlr.refreshToken,
      } satisfies z.infer<typeof RefreshPayload>),
    };
    return { tokens, accessExp };
  }

  /** For `expires_in`. At least 1, since some clients take 0 to mean "never". */
  #secondsUntil(exp: number): number {
    return Math.max(1, exp - this.#seconds());
  }

  /** Forget finished refreshes and unexchanged sign-ins whose time is up. */
  #sweep(): void {
    const now = this.#now();
    for (const [key, entry] of this.#refreshes) if (entry.until <= now) this.#refreshes.delete(key);
    for (const [id, entry] of this.#signIns) if (entry.until <= now) this.#signIns.delete(id);
  }

  #openCode(client: OAuthClientInformationFull, sealed: string): z.infer<typeof CodePayload> {
    const parsed = CodePayload.safeParse(this.#sealer.open('code', sealed));
    if (!parsed.success) throw new InvalidGrantError('Invalid authorization code');
    if (parsed.data.exp <= this.#seconds()) {
      throw new InvalidGrantError('Authorization code has expired');
    }
    if (parsed.data.cid !== fingerprint(client.client_id)) {
      throw new InvalidGrantError('Authorization code was issued to another client');
    }
    return parsed.data;
  }

  /**
   * RFC 8707 resource indicator. We protect one resource, so accept its URL or the bare origin
   * (some clients send that), with or without a trailing slash.
   */
  #checkResource(resource: URL | undefined): void {
    if (resource === undefined) return;
    const ours = new URL(this.#resource);
    const path = resource.pathname.replace(/\/$/, '');
    const sameOrigin =
      resource.origin === ours.origin && resource.search === '' && resource.hash === '';
    if (!sameOrigin || (path !== '' && path !== ours.pathname)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.#resource}`);
    }
  }

  #client(clientId: string): OAuthClientInformationFull | undefined {
    const parsed = ClientPayload.safeParse(this.#sealer.open('client', clientId));
    if (!parsed.success) return undefined;
    // A client registered with a redirect URI that's since been removed from config can't be used.
    if (!parsed.data.r.every((uri) => this.isAllowedRedirectUri(uri))) return undefined;
    return this.#clientInfo(clientId, parsed.data);
  }

  #clientInfo(clientId: string, payload: z.infer<typeof ClientPayload>) {
    return {
      client_id: clientId,
      client_id_issued_at: payload.iat,
      client_name: payload.n,
      redirect_uris: payload.r,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    } satisfies OAuthClientInformationFull;
  }

  #seconds(): number {
    return Math.floor(this.#now() / 1000);
  }
}
