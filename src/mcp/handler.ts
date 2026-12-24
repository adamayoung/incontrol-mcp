import {
  createMcpHandler,
  isLegacyRequest,
  type McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { type NodeMcpRequestHandler, toNodeHandler } from '@modelcontextprotocol/node';
import { type Logger, sdkLogger } from '../util/logger.js';

/**
 * Answers one HTTP request with a server made for it by `build`, so tokens never outlive it.
 * Serves clients on the 2026-07-28 protocol and older ones, which open with `initialize`. Older
 * clients get plain JSON here: `createMcpHandler` alone would answer them with an event stream.
 */
export function mcpRequestHandler(build: () => McpServer, logger: Logger): NodeMcpRequestHandler {
  const onerror = (error: Error) => logger.warn('mcp request failed', { reason: reasonOf(error) });
  const modern = createMcpHandler(build, { legacy: 'reject', logger: sdkLogger(logger), onerror });

  return toNodeHandler(
    {
      fetch: async (request, options) => {
        const parsedBody = options?.parsedBody;
        if (!(await isLegacyRequest(request, parsedBody))) return modern.fetch(request, options);
        const server = build();
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        // Aborted if the client goes away before the answer.
        request.signal.addEventListener('abort', () => void server.close(), { once: true });
        await server.connect(transport);
        return transport.handleRequest(request, { parsedBody });
      },
    },
    { onerror: (error) => logger.error('mcp request failed', { reason: reasonOf(error) }) },
  );
}

/**
 * What the SDK's message says before its first colon, such as "Rejected inbound request
 * (method-header-mismatch)". The rest can quote the caller's headers and arguments.
 */
function reasonOf(error: Error): string {
  return `${error.name}: ${error.message.split(':', 1)[0]}`;
}
