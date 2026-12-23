import express, { type ErrorRequestHandler, type Express } from 'express';
import type { Config } from '../config.js';
import type { Logger } from '../util/logger.js';
import { SERVER_VERSION } from '../version.js';

export interface AppDependencies {
  logger: Logger;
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

  // The OAuth server and POST /mcp mount here. /mcp must never be served without sign-in.

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const onError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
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
