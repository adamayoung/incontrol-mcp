import type { JlrConfig } from '../config.js';
import type { Logger } from '../util/logger.js';
import { Cooldown, JlrDataApi } from './api.js';
import { JlrAuthClient } from './auth.js';
import { JlrHttp } from './http.js';
import type { JlrSession } from './session.js';
import type { JlrApi, JlrAuth } from './types.js';

export interface JlrClient {
  readonly auth: JlrAuth;
  /** The data API for one request. `logger` should be that request's own. */
  api(session: JlrSession, logger: Logger): JlrApi;
}

/** Everything that talks to JLR. Create one per process: it remembers when JLR says to wait. */
export function createJlrClient(options: {
  config: JlrConfig;
  logger: Logger;
  fetch?: typeof fetch;
  now?: () => number;
}): JlrClient {
  const { config, logger } = options;
  const now = options.now ?? Date.now;
  const http = new JlrHttp({
    fetch: options.fetch ?? globalThis.fetch,
    dpopKey: config.dpopKey,
    now,
  });
  const cooldown = new Cooldown(now);
  return {
    auth: new JlrAuthClient({
      http,
      clientId: config.clientId,
      clientKey: config.clientKey,
      logger,
      now,
    }),
    api: (session, requestLogger) =>
      new JlrDataApi({ http, session, cooldown, logger: requestLogger, now }),
  };
}
