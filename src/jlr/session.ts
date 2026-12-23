import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { normaliseVin } from './vin.js';

const REDACTED = '[REDACTED]';

/**
 * Who is calling, for one HTTP request: the JLR access token and what it covers, opened from our
 * sealed access token. Never persisted; every way of turning it into text is redacted so an
 * accidental log line can't leak the token or a VIN.
 */
export class JlrSession {
  readonly #accessToken: string;
  readonly #vin: string;
  readonly #categories: readonly string[];

  /** `vin` is ALLOWED_VIN, once sign-in has checked that the token covers it. */
  constructor(accessToken: string, vin: string, categories: readonly string[]) {
    if (accessToken.length === 0) throw new Error('Access token is required');
    const normalised = normaliseVin(vin);
    if (normalised === undefined) throw new Error('A valid VIN is required');
    this.#accessToken = accessToken;
    this.#vin = normalised;
    this.#categories = Object.freeze([...categories]);
    Object.freeze(this);
  }

  /** The JLR access token. Hand it only to JLR. */
  get accessToken(): string {
    return this.#accessToken;
  }

  /** Personal data: don't log it or put it in a tool result. */
  get vin(): string {
    return this.#vin;
  }

  /** Data categories the token covers. Empty if JLR's token doesn't list them. */
  get categories(): readonly string[] {
    return this.#categories;
  }

  /** Opaque, stable key for limits and caches: a hash of the VIN. */
  get accountKey(): string {
    return createHash('sha256')
      .update(`incontrol-mcp/account/${this.#vin}`)
      .digest('base64url')
      .slice(0, 22);
  }

  toJSON(): Record<string, string> {
    return { accessToken: REDACTED, vin: REDACTED };
  }

  toString(): string {
    return `JlrSession(${REDACTED})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
