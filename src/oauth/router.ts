import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import {
  createOAuthMetadata,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { clientKey } from '../auth/middleware.js';
import type { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { OAuthConfig } from '../config.js';
import type { JlrAuth, JlrTokens } from '../jlr/types.js';
import type { Logger } from '../util/logger.js';
import { sendApprovePage, sendMessagePage, sendPassphrasePage } from './loginPage.js';
import { type DeviceSignIn, JlrOAuthProvider, SIGN_IN_REPLAY_MS } from './provider.js';
import { TokenSealer } from './sealer.js';

const RESOURCE_NAME = 'Land Rover vehicle data';

export interface OAuthServer {
  /** Mount at the app root: metadata, /register, /authorize, /login and /token. */
  router: Router;
  provider: JlrOAuthProvider;
  /** URL of the RFC 9728 protected resource metadata, for `WWW-Authenticate` on /mcp. */
  resourceMetadataUrl: string;
}

export interface OAuthServerOptions {
  config: OAuthConfig;
  jlrAuth: JlrAuth;
  isAllowed: (vin: string) => boolean;
  /** False while JLR_CLIENT_ID or ALLOWED_VIN is unset: every sign-in is refused. */
  configured: boolean;
  limiter: FailedAuthLimiter;
  logger: Logger;
  now?: () => number;
}

const PassphraseForm = z.object({
  request: z.string().min(1).max(8192),
  passphrase: z.string().max(256).default(''),
});

const DeviceForm = z.object({ device: z.string().min(1).max(12_288) });

/**
 * The server's own OAuth 2.1 authorization server. Sign-in has two steps on our page: the
 * server's sign-in passphrase, then JLR's device-code flow, where the user approves the sign-in
 * on JLR's own site. We then hand the client sealed tokens that carry JLR's tokens. The MCP
 * SDK's router supplies the standard endpoints and metadata.
 */
export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const { config, jlrAuth, isAllowed, limiter, logger } = options;
  const issuer = new URL(config.publicUrl.origin);
  const resource = new URL('/mcp', issuer);

  const provider = new JlrOAuthProvider({
    sealer: new TokenSealer(config.tokenKey),
    resource,
    redirectUris: config.redirectUris,
    jlrAuth,
    isAllowed,
    logger,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
    now: options.now,
  });

  // express-rate-limit, keyed the same way as our own limiter (App Service appends ports to IPs).
  const rateLimit = (limit: number) => ({
    limit,
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req: Request) => clientKey(req),
    validate: false,
  });

  const metadata = createOAuthMetadata({ provider, issuerUrl: issuer });

  const router = Router();
  // RFC 9207: we send `iss` on every authorization response (see withIssuer), and say so. ChatGPT
  // only uses its stable callback URL for servers that do. Served ahead of the SDK's copy.
  router.use(
    '/.well-known/oauth-authorization-server',
    metadataHandler({ ...metadata, authorization_response_iss_parameter_supported: true }),
  );
  router.use('/authorize', withIssuer(issuer.href));
  router.use('/token', basicClientAuth);
  const loginDeps: LoginDeps = {
    provider,
    jlrAuth,
    passphrase: digest(config.signInPassphrase),
    isAllowed,
    configured: options.configured,
    limiter,
    logger,
    issuer: issuer.href,
    now: options.now ?? Date.now,
    lastPoll: new Map(),
    checks: new Map(),
  };
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  router.post('/login', form, passphraseHandler(loginDeps));
  router.post('/login/poll', form, pollHandler(loginDeps));
  router.post('/login/complete', form, completeHandler(loginDeps));
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: RESOURCE_NAME,
      authorizationOptions: { rateLimit: rateLimit(100) },
      tokenOptions: { rateLimit: rateLimit(100) },
      clientRegistrationOptions: { rateLimit: rateLimit(30), clientIdGeneration: false },
    }),
  );
  // Clients that ignore the WWW-Authenticate pointer probe the root path too.
  router.use(
    '/.well-known/oauth-protected-resource',
    metadataHandler({
      resource: resource.href,
      authorization_servers: [metadata.issuer],
      resource_name: RESOURCE_NAME,
    }),
  );

  return {
    router,
    provider,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', issuer).href,
  };
}

/**
 * The SDK's /authorize sends error redirects without `iss`. RFC 9207 wants it on every response,
 * so add it to any redirect that lacks it.
 */
function withIssuer(issuer: string): RequestHandler {
  return (_req, res, next) => {
    const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
    res.redirect = ((status: number, url: string) => {
      if (URL.canParse(url)) {
        const target = new URL(url);
        if (!target.searchParams.has('iss')) target.searchParams.set('iss', issuer);
        url = target.href;
      }
      redirect(status, url);
    }) as Response['redirect'];
    next();
  };
}

/**
 * Accept `client_secret_basic`-style client authentication at /token. Our clients are public, so
 * there is no secret to check, but some clients put the client_id in a Basic header rather than
 * the form body, where the SDK looks for it. Copy it across.
 */
const basicClientAuth: RequestHandler = (req, res, next) => {
  express.urlencoded({ extended: false, limit: '64kb' })(req, res, (error?: unknown) => {
    if (error !== undefined) {
      next(error);
      return;
    }
    const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(
      req.headers.authorization ?? '',
    );
    const body: unknown = req.body;
    if (match?.[1] !== undefined && typeof body === 'object' && body !== null) {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      let clientId = '';
      try {
        clientId = decodeURIComponent(decoded.slice(0, Math.max(decoded.indexOf(':'), 0)));
      } catch {
        // Malformed escapes: leave the body alone and let the SDK reject the request.
      }
      const form = body as Record<string, unknown>;
      if (clientId !== '' && form.client_id === undefined) form.client_id = clientId;
    }
    next();
  });
};

interface LoginDeps {
  provider: JlrOAuthProvider;
  jlrAuth: JlrAuth;
  /** SHA-256 of the sign-in passphrase, compared in constant time. */
  passphrase: Buffer;
  isAllowed: (vin: string) => boolean;
  configured: boolean;
  limiter: FailedAuthLimiter;
  logger: Logger;
  issuer: string;
  now: () => number;
  /** When each device code was last checked with JLR (by hash), to honour JLR's interval. */
  lastPoll: Map<string, number>;
  /**
   * Checks in flight or finished, by the same hash. JLR gives the tokens for a device code only
   * once, so if the browser loses our answer (a dropped connection, a phone app put in the
   * background) or two checks race, the next one gets the same result. The
   * tokens themselves are held by the provider.
   */
  checks: Map<string, { until: number; result: Promise<CheckResult> }>;
}

type Pending = { kind: 'pending'; interval: number };
type Failed = { kind: 'failed'; status: number; title: string; message: string };
type CheckResult = Pending | Failed | { kind: 'approved'; signInId: string };

type Outcome = Pending | Failed | { kind: 'done'; redirect: string };

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

const expired = (res: Response) =>
  sendMessagePage(
    res,
    400,
    'Sign-in link expired',
    'Go back to the app you were connecting and start again.',
  );

/** The same answer for a declined sign-in or one without the allowed vehicle, so neither is revealed. */
const REFUSED: Failed = {
  kind: 'failed',
  status: 403,
  title: 'Sign-in failed',
  message: "This server didn't accept that JLR sign-in. Go back to your app to start again.",
};

/** POST /login: check the passphrase, then start JLR's device-code sign-in. */
function passphraseHandler(deps: LoginDeps): RequestHandler {
  const { provider, jlrAuth, limiter, logger } = deps;

  return async (req: Request, res: Response) => {
    const key = clientKey(req);
    const retryAfterMs = limiter.retryAfterMs(key);
    if (retryAfterMs > 0) {
      auditAuth(logger, 'login_rate_limited', { ip: key });
      res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      sendMessagePage(res, 429, 'Too many attempts', 'Wait a few minutes, then try again.');
      return;
    }

    const form = PassphraseForm.safeParse(req.body);
    const request = form.success ? provider.openRequest(form.data.request) : undefined;
    if (!form.success || request === undefined) {
      expired(res);
      return;
    }

    if (!timingSafeEqual(digest(form.data.passphrase), deps.passphrase)) {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_failed', { ip: key, step: 'passphrase' });
      sendPassphrasePage(res, 401, {
        request: form.data.request,
        redirectUri: request.r,
        clientName: request.n,
        error: "That passphrase isn't right.",
      });
      return;
    }

    // Only said to someone who knows the passphrase.
    if (!deps.configured) {
      auditAuth(logger, 'login_failed', { ip: key, step: 'not_configured' });
      sendMessagePage(
        res,
        503,
        "Sign-in isn't set up yet",
        'This server still needs JLR_CLIENT_ID and ALLOWED_VIN, from data.jlr.com.',
      );
      return;
    }

    let device;
    try {
      device = await jlrAuth.startDeviceAuthorization();
    } catch (error) {
      logger.error('oauth login could not start JLR sign-in', { error });
      sendMessagePage(res, 502, "Couldn't reach JLR", 'Try again in a minute.');
      return;
    }
    auditAuth(logger, 'login_started', { ip: key, client: request.cid });
    sendApprovePage(res, 200, {
      device: provider.sealDevice(request, device),
      userCode: device.userCode,
      verificationUrl: device.verificationUrl,
      intervalSeconds: device.intervalSeconds,
      redirectUri: request.r,
      clientName: request.n,
    });
  };
}

/** POST /login/poll: the approve page's background check. Answers JSON. */
function pollHandler(deps: LoginDeps): RequestHandler {
  return async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const form = DeviceForm.safeParse(req.body);
    const device = form.success ? deps.provider.openDevice(form.data.device) : undefined;
    if (device === undefined) {
      res.status(400).json({ status: 'failed', message: 'Sign-in link expired. Start again.' });
      return;
    }
    const outcome = await checkDevice(deps, device, clientKey(req));
    switch (outcome.kind) {
      case 'pending':
        res.json({ status: 'pending', interval: outcome.interval });
        return;
      case 'done':
        res.json({ status: 'done', redirect: outcome.redirect });
        return;
      case 'failed':
        res.status(outcome.status).json({ status: 'failed', message: outcome.message });
    }
  };
}

/** POST /login/complete: the "I've approved it" button, for browsers without the script. */
function completeHandler(deps: LoginDeps): RequestHandler {
  return async (req: Request, res: Response) => {
    const form = DeviceForm.safeParse(req.body);
    const device = form.success ? deps.provider.openDevice(form.data.device) : undefined;
    if (!form.success || device === undefined) {
      expired(res);
      return;
    }
    const outcome = await checkDevice(deps, device, clientKey(req));
    switch (outcome.kind) {
      case 'pending':
        sendApprovePage(res, 200, {
          device: form.data.device,
          userCode: device.uc,
          verificationUrl: device.url,
          intervalSeconds: outcome.interval,
          redirectUri: device.r,
          clientName: device.n,
          error: "JLR hasn't confirmed it yet. Approve it with JLR, then try again.",
        });
        return;
      case 'done':
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.redirect(303, outcome.redirect);
        return;
      case 'failed':
        sendMessagePage(res, outcome.status, outcome.title, outcome.message);
    }
  };
}

/** Whether the sign-in is approved yet; if so, the redirect that takes it back to the client. */
async function checkDevice(deps: LoginDeps, device: DeviceSignIn, ip: string): Promise<Outcome> {
  const { provider, checks, issuer } = deps;
  const key = createHash('sha256').update(device.dc).digest('base64url');
  const now = deps.now();
  for (const [entry, { until }] of checks) if (until <= now) checks.delete(entry);

  let result = checks.get(key)?.result;
  if (result === undefined) {
    result = askJlr(deps, device, key, ip);
    checks.set(key, { until: now + SIGN_IN_REPLAY_MS, result });
    // Still waiting (or it threw): the next check asks JLR again.
    const forget = () => checks.delete(key);
    result.then((settled) => settled.kind === 'pending' && forget(), forget);
  }
  const settled = await result;
  if (settled.kind !== 'approved') return settled;
  // A fresh code each time: the one that got lost may have expired since.
  return { kind: 'done', redirect: provider.issueCode(device, settled.signInId, issuer) };
}

/** Ask JLR (at most once per interval) whether the device code was approved, and finish. */
async function askJlr(
  deps: LoginDeps,
  device: DeviceSignIn,
  key: string,
  ip: string,
): Promise<CheckResult> {
  const { jlrAuth, logger, lastPoll } = deps;
  const now = deps.now();
  if (device.exp * 1000 <= now) {
    return {
      kind: 'failed',
      status: 400,
      title: 'Sign-in expired',
      message: 'The code expired before it was approved. Go back to your app and start again.',
    };
  }

  const last = lastPoll.get(key);
  if (last !== undefined && now - last < device.iv * 1000) {
    return { kind: 'pending', interval: device.iv };
  }
  if (lastPoll.size >= 1000) {
    for (const [entry, at] of lastPoll) if (now - at > 15 * 60 * 1000) lastPoll.delete(entry);
    if (lastPoll.size >= 1000) lastPoll.clear();
  }
  lastPoll.set(key, now);

  let poll;
  try {
    poll = await jlrAuth.pollDeviceToken({ deviceCode: device.dc, codeVerifier: device.cv });
  } catch (error) {
    logger.warn('oauth login could not check JLR sign-in', { error });
    return { kind: 'pending', interval: device.iv * 2 };
  }
  switch (poll.status) {
    case 'pending':
      return { kind: 'pending', interval: device.iv };
    case 'slow_down':
      return { kind: 'pending', interval: device.iv + 5 };
    case 'denied':
      auditAuth(logger, 'login_failed', { ip, step: 'declined' });
      return REFUSED;
    case 'expired':
      return {
        kind: 'failed',
        status: 400,
        title: 'Sign-in expired',
        message: 'The code expired before it was approved. Go back to your app and start again.',
      };
    case 'ok':
      return finishSignIn(deps, device, poll.tokens, ip);
  }
}

/** JLR approved: check its token covers the allowed vehicle, and hold the sign-in for exchange. */
function finishSignIn(
  deps: LoginDeps,
  device: DeviceSignIn,
  tokens: JlrTokens,
  ip: string,
): CheckResult {
  const { provider, isAllowed, limiter, logger } = deps;
  const vin = tokens.vins.find((candidate) => isAllowed(candidate));
  if (vin === undefined) {
    limiter.recordFailure(ip);
    // `no_vehicles` points at the credential's setup on data.jlr.com rather than at the caller.
    const step = tokens.vins.length === 0 ? 'no_vehicles' : 'vehicle';
    auditAuth(logger, 'login_not_allowed', { ip, step });
    return REFUSED;
  }
  auditAuth(logger, 'login', { ip, client: device.cid });
  return {
    kind: 'approved',
    signInId: provider.holdSignIn({ vin, tokens, issuedAt: deps.now() }),
  };
}
