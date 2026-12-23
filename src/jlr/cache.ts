import { isJlrError } from './errors.js';

const MINUTE = 60_000;

/**
 * How long each kind of answer is reused, in ms. JLR publishes no rate limit, and the car reports
 * at most every few minutes, so these are cautious guesses.
 */
export const LIFETIMES = {
  vehicle: 24 * 60 * MINUTE,
  status: 2 * MINUTE,
  location: 2 * MINUTE,
  journeys: 5 * MINUTE,
} as const;

export type CacheKind = keyof typeof LIFETIMES;

export interface Cached<T> {
  value: T;
  /** When the value was fetched from JLR (ms since epoch). Not when the car reported it. */
  asOf: number;
  fromCache: boolean;
  /** True when the value is past its lifetime but JLR is refusing calls for now. */
  stale: boolean;
}

export interface CacheGet<T> {
  /** `session.accountKey`. Entries never cross accounts. */
  account: string;
  kind: CacheKind;
  /** Tells apart entries of one kind, e.g. a journeys page. */
  key?: string;
  load: () => Promise<T>;
  /** False for an answer not worth reusing, such as an empty one. Default: keep everything. */
  keep?: (value: T) => boolean;
}

/**
 * In-memory cache of JLR's answers. Holds vehicle data only, never tokens. Concurrent requests for
 * the same entry share one call. While JLR is rate limiting us, an expired entry is served (marked
 * stale) rather than failing.
 */
export class JlrCache {
  readonly #entries = new Map<string, { value: unknown; at: number }>();
  readonly #inFlight = new Map<string, Promise<unknown>>();
  readonly #now: () => number;
  readonly #maxEntries: number;

  constructor(options: { now?: () => number; maxEntries?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 200;
  }

  async get<T>(request: CacheGet<T>): Promise<Cached<T>> {
    const fullKey = `${request.account}|${request.kind}|${request.key ?? ''}`;
    const entry = this.#entries.get(fullKey);
    if (entry !== undefined && this.#now() - entry.at < LIFETIMES[request.kind]) {
      return { value: entry.value as T, asOf: entry.at, fromCache: true, stale: false };
    }

    let flight = this.#inFlight.get(fullKey);
    if (flight === undefined) {
      const started = request.load();
      flight = started;
      this.#inFlight.set(fullKey, started);
      const clear = () => this.#inFlight.delete(fullKey);
      started.then(clear, clear);
    }
    try {
      const value = (await flight) as T;
      const at = this.#now();
      if (request.keep?.(value) ?? true) this.#set(fullKey, value, at);
      return { value, asOf: at, fromCache: false, stale: false };
    } catch (error) {
      if (entry !== undefined && isJlrError(error, 'rate_limited')) {
        return { value: entry.value as T, asOf: entry.at, fromCache: true, stale: true };
      }
      throw error;
    }
  }

  #set(fullKey: string, value: unknown, at: number): void {
    this.#entries.delete(fullKey);
    if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done !== true) this.#entries.delete(oldest.value);
    }
    this.#entries.set(fullKey, { value, at });
  }
}
