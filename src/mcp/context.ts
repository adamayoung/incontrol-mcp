import type { CallerClient } from '../audit/audit.js';
import type { JlrCache } from '../jlr/cache.js';
import type { JlrSession } from '../jlr/session.js';
import type { JlrApi } from '../jlr/types.js';
import type { Logger } from '../util/logger.js';

/**
 * Everything a tool handler needs about the current request. A new context (and a new MCP server)
 * is built for every HTTP request, so nothing here outlives it except the shared cache.
 */
export interface ToolContext {
  /** Who is calling. Never log or return the token or VIN. */
  readonly session: JlrSession;
  /** JLR's API, already bound to this session's token and car. */
  readonly jlr: JlrApi;
  /** Shared cache of JLR's answers (no tokens). */
  readonly cache: JlrCache;
  /** Request-scoped logger (already tagged with a request id). */
  readonly logger: Logger;
  /** Which OAuth client is calling, for the audit log. Unknown when left out. */
  readonly client?: CallerClient;
}
