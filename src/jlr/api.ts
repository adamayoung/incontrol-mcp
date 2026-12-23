import type { Logger } from '../util/logger.js';
import { JlrError } from './errors.js';
import { type JlrHttp, retryAfterSeconds } from './http.js';
import { parseJourneys, parseSnapshot } from './payloads.js';
import type { JlrSession } from './session.js';
import type { JlrApi, JourneyPage, JourneyQuery, SignalSnapshot } from './types.js';

export const DATA_URL = 'https://data.jlr-vcdp.com';

/** JLR's default page size. */
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

/**
 * When JLR next accepts data calls. Shared by every session: JLR limits the credential, and there
 * is only one.
 */
export class Cooldown {
  readonly #now: () => number;
  #until = 0;

  constructor(now: () => number) {
    this.#now = now;
  }

  get remainingSeconds(): number {
    return Math.max(0, Math.ceil((this.#until - this.#now()) / 1000));
  }

  start(seconds: number): void {
    this.#until = Math.max(this.#until, this.#now() + seconds * 1000);
  }
}

export interface JlrApiOptions {
  http: JlrHttp;
  session: JlrSession;
  cooldown: Cooldown;
  logger: Logger;
  now: () => number;
}

/** The Data Hub's REST API for one session. Only ever sends GET, and only for the session's car. */
export class JlrDataApi implements JlrApi {
  readonly #options: JlrApiOptions;

  constructor(options: JlrApiOptions) {
    this.#options = options;
  }

  async getVehicle(): Promise<SignalSnapshot> {
    return parseSnapshot(await this.#get('vehicle', ''));
  }

  async getStatus(): Promise<SignalSnapshot> {
    return parseSnapshot(await this.#get('status', '/status'));
  }

  async getLocation(): Promise<SignalSnapshot> {
    return parseSnapshot(await this.#get('location', '/location'));
  }

  async listJourneys(query: JourneyQuery = {}): Promise<JourneyPage> {
    const { page = 0, size = DEFAULT_PAGE_SIZE, from, to } = query;
    if (!Number.isSafeInteger(page) || page < 0) {
      throw new JlrError('invalid', 'page must be 0 or more');
    }
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
      throw new JlrError('invalid', `size must be 1 to ${MAX_PAGE_SIZE}`);
    }
    const params: Record<string, string> = { page: String(page), size: String(size) };
    if (from !== undefined) params.from = utc(from);
    if (to !== undefined) params.to = utc(to);
    return parseJourneys(await this.#get('journeys', '/journeys', params), page, size);
  }

  async #get(label: string, path: string, params: Record<string, string> = {}): Promise<unknown> {
    const { http, session, cooldown, logger, now } = this.#options;
    const wait = cooldown.remainingSeconds;
    if (wait > 0) {
      throw new JlrError('rate_limited', 'JLR asked for fewer calls', { retryAfterSeconds: wait });
    }
    // The session has already checked the VIN is 17 letters and digits.
    const url = new URL(`/v1/vehicles/${session.vin}${path}`, DATA_URL);
    url.search = new URLSearchParams(params).toString();

    const res = await http.send({
      label,
      url,
      method: 'GET',
      headers: { Authorization: `DPoP ${session.accessToken}` },
      dpop: true,
      accessToken: session.accessToken,
      logger,
    });
    if (res.ok) {
      try {
        return await res.json();
      } catch {
        throw new JlrError('upstream', 'Unexpected answer from JLR');
      }
    }
    switch (res.status) {
      case 400:
        throw new JlrError('invalid', 'JLR did not accept the request');
      case 401:
        throw new JlrError('auth', 'JLR refused the access token');
      case 403:
        throw new JlrError('forbidden', 'JLR does not allow this data for the car');
      case 404:
        throw new JlrError('not_found', 'JLR has no such data for the car');
      case 429: {
        const seconds = retryAfterSeconds(res, now());
        cooldown.start(seconds);
        throw new JlrError('rate_limited', 'JLR asked for fewer calls', {
          retryAfterSeconds: seconds,
        });
      }
      default:
        logger.warn('jlr call failed', { call: label, status: res.status });
        throw new JlrError('upstream', 'JLR could not answer');
    }
  }

  toJSON(): string {
    return '[JlrDataApi]';
  }
}

/** ISO 8601 UTC to the second, as JLR's documentation shows it. */
function utc(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new JlrError('invalid', 'Not a valid date');
  return `${date.toISOString().slice(0, 19)}Z`;
}
