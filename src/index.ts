import { loadConfig } from './config.js';
import { createApp } from './http/app.js';
import { createJlrClient } from './jlr/client.js';
import { createLogger } from './util/logger.js';
import { SERVER_VERSION } from './version.js';

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
const app = createApp(config, { logger, jlr: createJlrClient({ config: config.jlr, logger }) });

const server = app.listen(config.port, config.host, () => {
  logger.info('incontrol-mcp listening', {
    host: config.host,
    port: config.port,
    version: SERVER_VERSION,
    revision: process.env.GIT_SHA,
    hostCheck: config.allowedHosts.length > 0,
  });
});

server.on('error', (error) => {
  logger.error('server error', { error });
  process.exit(1);
});

function shutdown(signal: NodeJS.Signals) {
  logger.info('shutting down', { signal });
  server.close(() => process.exit(0));
  // Don't hang on open keep-alive connections.
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
