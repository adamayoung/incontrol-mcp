import { createHash, type KeyObject, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Logger } from '../util/logger.js';
import { JlrError } from './errors.js';
import { type JlrHttp, retryAfterSeconds } from './http.js';
import { readClaims, signJwt } from './jwt.js';
import type { DeviceAuthorization, DevicePoll, JlrAuth, JlrTokens } from './types.js';
import { normaliseVin } from './vin.js';

const BASE = 'https://auth.jlr-vcdp.com/realms/public/protocol/openid-connect';
export const DEVICE_URL = `${BASE}/auth/device`;
export const TOKEN_URL = `${BASE}/token`;

const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const ASSERTION_SECONDS = 300;
/** Used when JLR doesn't say: the lifetime seen in practice (its docs say an hour). */
const DEFAULT_ACCESS_SECONDS = 300;

const DeviceResponse = z.object({
  device_code: z.string().min(1).max(4096),
  user_code: z.string().min(1).max(64),
  verification_uri: z.url({ protocol: /^https$/ }),
  verification_uri_complete: z.url({ protocol: /^https$/ }).optional(),
  expires_in: z.number().int().positive().max(3600),
  interval: z.number().int().min(1).max(60).optional(),
});

const TokenResponse = z.object({
  access_token: z.string().min(1).max(16_384),
  refresh_token: z.string().min(1).max(16_384).optional(),
  expires_in: z.number().positive().optional(),
  refresh_expires_in: z.number().optional(),
});

const OAuthErrorBody = z.object({ error: z.string() });

/** OAuth errors meaning the grant or the credential itself is dead, not that JLR is unwell. */
const AUTH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

export interface JlrAuthOptions {
  http: JlrHttp;
  /** Unset until the credential exists at data.jlr.com; every call then rejects as `invalid`. */
  clientId: string | undefined;
  clientKey: KeyObject;
  logger: Logger;
  now: () => number;
}

/** JLR's OAuth server. We prove who we are with a signed assertion instead of a client secret. */
export class JlrAuthClient implements JlrAuth {
  readonly #options: JlrAuthOptions;

  constructor(options: JlrAuthOptions) {
    this.#options = options;
  }

  async startDeviceAuthorization(): Promise<DeviceAuthorization> {
    const codeVerifier = randomBytes(48).toString('base64url');
    const res = await this.#post('device', DEVICE_URL, false, {
      response_type: 'device_code',
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    const body = await json(res);
    if (!res.ok) throw this.#failure('device', res, oauthError(body));
    const parsed = DeviceResponse.safeParse(body);
    if (!parsed.success) throw new JlrError('upstream', 'Unexpected answer from JLR sign-in');
    const device = parsed.data;
    return {
      deviceCode: device.device_code,
      codeVerifier,
      userCode: device.user_code,
      verificationUrl: device.verification_uri_complete ?? device.verification_uri,
      expiresInSeconds: device.expires_in,
      intervalSeconds: device.interval ?? 5,
    };
  }

  async pollDeviceToken(
    device: Pick<DeviceAuthorization, 'deviceCode' | 'codeVerifier'>,
  ): Promise<DevicePoll> {
    const res = await this.#post('device token', TOKEN_URL, true, {
      grant_type: DEVICE_GRANT,
      device_code: device.deviceCode,
      code_verifier: device.codeVerifier,
    });
    const body = await json(res);
    if (res.ok) return { status: 'ok', tokens: tokensFrom(body) };
    const error = oauthError(body);
    switch (error) {
      case 'authorization_pending':
        return { status: 'pending' };
      case 'slow_down':
        return { status: 'slow_down' };
      case 'access_denied':
        return { status: 'denied' };
      case 'expired_token':
      case 'invalid_grant':
        return { status: 'expired' };
      default:
        throw this.#failure('device token', res, error);
    }
  }

  async refresh(refreshToken: string): Promise<JlrTokens> {
    const res = await this.#post('refresh', TOKEN_URL, true, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    const body = await json(res);
    if (!res.ok) throw this.#failure('refresh', res, oauthError(body));
    return tokensFrom(body, refreshToken);
  }

  #post(
    label: string,
    url: string,
    dpop: boolean,
    fields: Record<string, string>,
  ): Promise<Response> {
    const { http, clientId, clientKey, logger, now } = this.#options;
    if (clientId === undefined) {
      return Promise.reject(new JlrError('invalid', 'JLR access is not set up on this server yet'));
    }
    return http.send({
      label,
      url: new URL(url),
      method: 'POST',
      dpop,
      logger,
      body: () => {
        const iat = Math.floor(now() / 1000);
        const assertion = signJwt(
          { typ: 'JWT' },
          {
            iss: clientId,
            sub: clientId,
            aud: TOKEN_URL,
            jti: randomUUID(),
            iat,
            exp: iat + ASSERTION_SECONDS,
          },
          clientKey,
        );
        return new URLSearchParams({
          client_id: clientId,
          client_assertion_type: ASSERTION_TYPE,
          client_assertion: assertion,
          ...fields,
        });
      },
    });
  }

  #failure(label: string, res: Response, error: string | undefined): JlrError {
    if (res.status === 429) {
      return new JlrError('rate_limited', 'JLR is asking for fewer sign-in calls', {
        retryAfterSeconds: retryAfterSeconds(res, this.#options.now()),
      });
    }
    const ended = res.status < 500 && error !== undefined && AUTH_ERRORS.has(error);
    this.#options.logger.warn('jlr sign-in call failed', {
      call: label,
      status: res.status,
      // A fixed vocabulary, so nothing JLR writes freely reaches the log.
      reason: ended ? error : 'other',
    });
    return ended
      ? new JlrError('auth', 'JLR no longer accepts this sign-in or credential')
      : new JlrError('upstream', 'JLR sign-in could not answer');
  }
}

async function json(res: Response): Promise<unknown> {
  return res.json().catch(() => undefined);
}

function oauthError(body: unknown): string | undefined {
  const parsed = OAuthErrorBody.safeParse(body);
  return parsed.success ? parsed.data.error : undefined;
}

function tokensFrom(body: unknown, previousRefreshToken?: string): JlrTokens {
  const parsed = TokenResponse.safeParse(body);
  const refreshToken = parsed.data?.refresh_token ?? previousRefreshToken;
  if (!parsed.success || refreshToken === undefined) {
    throw new JlrError('upstream', 'Unexpected token answer from JLR');
  }
  const { access_token: accessToken, expires_in, refresh_expires_in } = parsed.data;
  const claims = readClaims(accessToken);
  return {
    accessToken,
    refreshToken,
    expiresInSeconds: Math.floor(expires_in ?? DEFAULT_ACCESS_SECONDS),
    // Zero means the refresh token doesn't expire.
    ...(refresh_expires_in === undefined || refresh_expires_in <= 0
      ? {}
      : { refreshExpiresInSeconds: Math.floor(refresh_expires_in) }),
    vins: strings(claims.vehicles)
      .map(normaliseVin)
      .filter((vin) => vin !== undefined),
    categories: strings(claims.categories),
  };
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}
