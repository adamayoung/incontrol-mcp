import { createHash, type KeyObject, randomUUID } from 'node:crypto';
import type { Logger } from '../util/logger.js';
import { JlrError } from './errors.js';
import { publicJwk, signJwt } from './jwt.js';

const TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_AFTER_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;

export interface JlrHttpOptions {
  fetch: typeof fetch;
  dpopKey: KeyObject;
  now: () => number;
}

export interface JlrRequest {
  /** Names the call in logs, since the URL can hold the VIN. */
  label: string;
  url: URL;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  /** Built afresh for each attempt, because a client assertion can only be used once. */
  body?: () => URLSearchParams;
  /** Send a DPoP proof (RFC 9449), tied to `accessToken` when there is one. */
  dpop: boolean;
  accessToken?: string;
  logger: Logger;
}

/** Sends requests to JLR, with DPoP proofs. Shared by every session, as it holds no tokens. */
export class JlrHttp {
  readonly #fetch: typeof fetch;
  readonly #dpopKey: KeyObject;
  readonly #jwk: ReturnType<typeof publicJwk>;
  readonly #now: () => number;
  /**
   * The latest `DPoP-Nonce` from each origin. JLR hasn't been seen sending one, but its sign-in
   * server can be switched to require them.
   */
  readonly #nonces = new Map<string, string>();

  constructor(options: JlrHttpOptions) {
    this.#fetch = options.fetch;
    this.#dpopKey = options.dpopKey;
    this.#jwk = publicJwk(options.dpopKey);
    this.#now = options.now;
  }

  async send(request: JlrRequest): Promise<Response> {
    const { origin } = request.url;
    // What this request sends. Another one may store a newer nonce while it is under way.
    const sent = this.#nonces.get(origin);
    const first = await this.#attempt(request);
    if (!request.dpop) return first;
    const nonce = first.headers.get('DPoP-Nonce');
    if (nonce === null || nonce === sent) return first;
    this.#nonces.set(origin, nonce);
    // Refused for want of this nonce: the request wasn't processed, so it's safe to repeat once.
    return (await wantsNonce(first)) ? this.#attempt(request) : first;
  }

  async #attempt(request: JlrRequest): Promise<Response> {
    const { label, url, method, logger } = request;
    const body = request.body?.();
    try {
      const res = await this.#fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
          ...request.headers,
          ...(request.dpop ? { DPoP: this.#proof(method, url, request.accessToken) } : {}),
        },
        ...(body === undefined ? {} : { body: body.toString() }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      logger.debug('jlr call', { call: label, status: res.status });
      return res;
    } catch (error) {
      // The name only: a message could quote the URL, and so the VIN.
      logger.warn('jlr unreachable', {
        call: label,
        reason: error instanceof Error ? error.name : 'unknown',
      });
      throw new JlrError('upstream', 'Could not reach JLR');
    }
  }

  #proof(method: string, url: URL, accessToken: string | undefined): string {
    const nonce = this.#nonces.get(url.origin);
    return signJwt(
      { typ: 'dpop+jwt', jwk: this.#jwk },
      {
        jti: randomUUID(),
        htm: method,
        htu: `${url.origin}${url.pathname}`,
        iat: Math.floor(this.#now() / 1000),
        ...(accessToken === undefined
          ? {}
          : { ath: createHash('sha256').update(accessToken).digest('base64url') }),
        ...(nonce === undefined ? {} : { nonce }),
      },
      this.#dpopKey,
    );
  }
}

/** RFC 9449: the sign-in server says so in the body, the data server in `WWW-Authenticate`. */
async function wantsNonce(res: Response): Promise<boolean> {
  if (res.status !== 400 && res.status !== 401) return false;
  if (res.headers.get('WWW-Authenticate')?.includes('use_dpop_nonce') === true) return true;
  const body = await res
    .clone()
    .text()
    .catch(() => '');
  return body.includes('use_dpop_nonce');
}

/** Seconds a 429 asks us to wait: a number or an HTTP date. A minute when it doesn't say. */
export function retryAfterSeconds(res: Response, now: number): number {
  const value = res.headers.get('Retry-After')?.trim() ?? '';
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - now) / 1000;
  if (!Number.isFinite(seconds)) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(Math.max(Math.ceil(seconds), 1), MAX_RETRY_AFTER_SECONDS);
}
