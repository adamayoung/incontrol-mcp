import { createHash } from 'node:crypto';
import { inspect } from 'node:util';

const REDACTED = '[REDACTED]';

/**
 * Who is calling, for one HTTP request: the allowed vehicle and the JLR access token for it, both
 * opened from our sealed access token. Never persisted; every way of turning it into text is
 * redacted so an accidental log line can't leak the VIN or token.
 */
export class VehicleSession {
  readonly #vin: string;
  readonly #accessToken: string;

  constructor(vin: string, accessToken: string) {
    if (vin.length === 0) throw new Error('VIN is required');
    if (accessToken.length === 0) throw new Error('Access token is required');
    this.#vin = normaliseVin(vin);
    this.#accessToken = accessToken;
    Object.freeze(this);
  }

  /** The vehicle's VIN. Personal data: hand it only to JLR, never to a log or tool result. */
  get vin(): string {
    return this.#vin;
  }

  /** The JLR access token. Hand it only to JLR. */
  get accessToken(): string {
    return this.#accessToken;
  }

  /** Opaque, stable key for call limits and caching. */
  get accountKey(): string {
    return createHash('sha256')
      .update(`incontrol-mcp/account/${this.#vin}`)
      .digest('base64url')
      .slice(0, 22);
  }

  toJSON(): Record<string, string> {
    return { vin: REDACTED, accessToken: REDACTED };
  }

  toString(): string {
    return `VehicleSession(${REDACTED})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export function normaliseVin(vin: string): string {
  return vin.trim().toUpperCase();
}

/** The ALLOWED_VIN check. There is no "allow any": without a VIN the server doesn't start. */
export function vinCheck(allowedVin: string): (vin: string) => boolean {
  const allowed = normaliseVin(allowedVin);
  if (allowed.length === 0) throw new Error('An allowed VIN is required');
  return (vin) => normaliseVin(vin) === allowed;
}
