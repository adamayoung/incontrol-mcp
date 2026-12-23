/**
 * Why a JLR call failed, coarsely:
 * - `auth`: JLR refused the token or the credential; the user needs to reconnect.
 * - `forbidden`: the credential doesn't cover this vehicle or data category, or (for location) the
 *   vehicle's user declaration at data.jlr.com is missing.
 * - `not_found`: JLR has nothing at this address for the vehicle.
 * - `rate_limited`: JLR asked us to slow down; see `retryAfterSeconds`.
 * - `invalid`: the request is malformed; the message is ours and safe to show.
 * - `upstream`: JLR failed, timed out or answered something unexpected.
 */
export type JlrErrorKind =
  'auth' | 'forbidden' | 'not_found' | 'rate_limited' | 'invalid' | 'upstream';

/** Messages are ours, never JLR's text, so they can't carry a VIN or token. */
export class JlrError extends Error {
  readonly kind: JlrErrorKind;
  /** For `rate_limited`: seconds to wait before calling again. */
  readonly retryAfterSeconds?: number;

  constructor(kind: JlrErrorKind, message: string, options: { retryAfterSeconds?: number } = {}) {
    super(message);
    this.name = 'JlrError';
    this.kind = kind;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export function isJlrError(error: unknown, kind?: JlrErrorKind): error is JlrError {
  return error instanceof JlrError && (kind === undefined || error.kind === kind);
}
