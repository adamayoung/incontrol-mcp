import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { type AuditDetails, annotate, type ErrorClass } from '../audit/audit.js';
import { isJlrError } from '../jlr/errors.js';
import type { ToolContext } from '../mcp/context.js';

/** Annotations for every tool: the Data Hub can't change anything. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** A successful tool result carrying JSON (pretty-printed text plus structured content). */
export function jsonResult(data: Record<string, unknown>, details?: AuditDetails): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
  return details === undefined ? result : annotate(result, { details });
}

/** A tool-level error the model can see and react to (not a protocol error). */
export function errorResult(message: string, errorClass?: ErrorClass): CallToolResult {
  const result: CallToolResult = { content: [{ type: 'text', text: message }], isError: true };
  return errorClass === undefined ? result : annotate(result, { errorClass });
}

/**
 * Runs a tool body and maps JLR failures to tool errors in one place. Messages are ours, never
 * JLR's own text. Catch a `forbidden` or `not_found` in the tool where it can say something more
 * useful, such as the declaration that location needs.
 */
export async function runTool(
  context: ToolContext,
  tool: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (isJlrError(error)) {
      switch (error.kind) {
        case 'auth':
          return errorResult(
            'JLR refused the saved sign-in. Ask the user to reconnect this server and approve the ' +
              'sign-in with JLR again.',
            'auth',
          );
        case 'forbidden':
          return errorResult(
            'JLR does not allow this data for the car. The user can check the credential’s data ' +
              'categories, and their declared relationship to the car, at data.jlr.com.',
            'forbidden',
          );
        case 'not_found':
          return errorResult('JLR has no such data for this car at the moment.', 'not_found');
        case 'rate_limited': {
          const seconds = error.retryAfterSeconds ?? 0;
          const wait = seconds > 0 ? `in ${Math.ceil(seconds)} seconds` : 'later';
          return errorResult(`JLR is asking for fewer calls. Try again ${wait}.`, 'rate_limited');
        }
        case 'invalid':
          // Our own messages, never JLR's text.
          return errorResult(error.message, 'invalid');
        case 'upstream':
          break;
      }
    }
    context.logger.error('tool failed', { tool, error });
    return errorResult(
      'Could not get an answer from JLR. Try again in a minute.',
      isJlrError(error) ? 'upstream' : 'internal',
    );
  }
}
