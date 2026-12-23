import { randomUUID } from 'node:crypto';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
  Router,
} from 'express';
import { ToolCallLimiter } from '../auth/callLimiter.js';
import { type AuthLocals, mcpAuth, sendJsonRpcError } from '../auth/middleware.js';
import { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { Config } from '../config.js';
import { JlrCache } from '../jlr/cache.js';
import type { JlrSession } from '../jlr/session.js';
import type { JlrApi, JlrAuth } from '../jlr/types.js';
import type { ToolContext } from '../mcp/context.js';
import { createMcpServer } from '../mcp/server.js';
import { createOAuthServer } from '../oauth/router.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import type { Logger } from '../util/logger.js';
import { SERVER_VERSION } from '../version.js';

/** The JLR Data Hub client. */
export interface JlrClient {
  auth: JlrAuth;
  /** The REST API, bound to one request's session. */
  api: (session: JlrSession, logger: Logger) => JlrApi;
}

export interface AppDependencies {
  logger: Logger;
  /** Without it, sign-in and /mcp aren't served at all. */
  jlr?: JlrClient;
  toolModules?: readonly ToolModule[];
  /** Clock for sign-in, tokens, limits and the cache, injectable for tests. */
  now?: () => number;
}

export function createApp(config: Config, deps: AppDependencies): Express {
  const { logger } = deps;

  const app = express();
  app.disable('x-powered-by');
  // Who may set X-Forwarded-For: a proxy on this machine by default, or N hops (TRUST_PROXY).
  app.set('trust proxy', config.trustProxy);

  // Request log: method, path, status, timing, IP. Never headers, bodies or query strings.
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info('request', {
        method: req.method,
        // originalUrl: req.path is rewritten by routers. Drop the query string.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: req.ip,
      });
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    // GIT_SHA is baked into the image, so a deploy can tell the new container is the live one.
    const revision = process.env.GIT_SHA;
    res.json({
      status: 'ok',
      version: SERVER_VERSION,
      ...(revision === undefined || revision === '' ? {} : { revision }),
    });
  });

  if (deps.jlr !== undefined) app.use(createMcpRouter(config, deps, deps.jlr));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const onError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    const status = httpStatusOf(error);
    if (!res.headersSent && (status === 400 || status === 413)) {
      sendJsonRpcError(res, status, -32700, status === 413 ? 'Request too large' : 'Parse error');
      return;
    }
    logger.error('unhandled error', { error });
    if (res.headersSent) {
      next(error);
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  };
  app.use(onError);

  return app;
}

/** The OAuth server and `POST /mcp`, which only answers bearer tokens that server issued. */
function createMcpRouter(config: Config, deps: AppDependencies, jlr: JlrClient): Router {
  const { logger, now } = deps;
  const toolModules = deps.toolModules ?? defaultToolModules;
  const cache = new JlrCache({ now });
  const { allowedVin } = config;
  // Unset means nobody, never anybody.
  const configured = allowedVin !== undefined && config.jlr.clientId !== undefined;
  const isAllowed = (vin: string) => configured && vin === allowedVin;
  const callLimiter = new ToolCallLimiter({
    windows: [
      { limit: config.callLimits.perMinute, windowMs: 60_000 },
      { limit: config.callLimits.perHour, windowMs: 3_600_000 },
    ],
    now,
  });

  const router = Router();
  const oauth = createOAuthServer({
    config: config.oauth,
    jlrAuth: jlr.auth,
    isAllowed,
    configured,
    limiter: new FailedAuthLimiter({
      limit: config.authFailureLimit,
      windowMs: config.authFailureWindowMs,
      now,
    }),
    logger,
    now,
  });
  router.use(oauth.router);

  const mcp = Router();
  if (config.allowedHosts.length > 0) {
    mcp.use(hostHeaderValidation([...config.allowedHosts]));
  }
  mcp.post(
    '/',
    mcpAuth({
      isAllowed,
      logger,
      bearer: {
        sessionFor: (token) => oauth.provider.sessionForAccessToken(token),
        clientFor: (token) => oauth.provider.clientForAccessToken(token),
        resourceMetadataUrl: oauth.resourceMetadataUrl,
      },
    }),
    express.json({ limit: '1mb' }),
    async (req: Request, res: Response<unknown, AuthLocals>) => {
      const requestLogger = logger.child({ requestId: randomUUID() });
      const { session, client } = res.locals;
      const context: ToolContext = {
        session,
        jlr: jlr.api(session, requestLogger),
        cache,
        logger: requestLogger,
        client,
      };

      // Stateless: a fresh server + transport per request, so tokens never outlive it.
      const server = createMcpServer(context, toolModules, { limiter: callLimiter });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        requestLogger.error('mcp request failed', { error });
        if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
      }
    },
  );
  mcp.all('/', (_req, res) => {
    // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
    res.setHeader('Allow', 'POST');
    sendJsonRpcError(res, 405, -32000, 'Method not allowed');
  });
  router.use('/mcp', mcp);

  return router;
}

function httpStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if (typeof error.status === 'number') return error.status;
  }
  return undefined;
}
