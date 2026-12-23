import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createJlrClient } from '../../src/jlr/client.js';
import { JlrSession } from '../../src/jlr/session.js';
import { createLogger } from '../../src/util/logger.js';
import { Signals } from '../../src/vehicle/signals.js';
import { locationFrom } from '../../src/vehicle/status.js';
import { ENV, VIN } from '../env.js';
import { fakeJlr } from './fakeJlr.js';

function setup(env: Record<string, string> = {}) {
  const clock = { now: Date.parse('2026-12-09T12:00:00Z') };
  const now = () => clock.now;
  const config = loadConfig({ ...ENV, ...env }).jlr;
  const jlr = fakeJlr({ clientKey: config.clientKey, now });
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const client = createJlrClient({ config, logger, fetch: jlr.fetch, now });
  /** Sign in, and return the data API for that session. */
  const signIn = async () => {
    const device = await client.auth.startDeviceAuthorization();
    jlr.state.device = 'approved';
    const poll = await client.auth.pollDeviceToken(device);
    if (poll.status !== 'ok') throw new Error(poll.status);
    const session = new JlrSession(poll.tokens.accessToken, VIN, poll.tokens.categories);
    return { tokens: poll.tokens, session, api: client.api(session, logger) };
  };
  return { ...jlr, client, clock, lines, logger, signIn };
}

describe('JLR sign-in', () => {
  it('starts a device sign-in and reports each polling state', async () => {
    const { client, state } = setup();
    const device = await client.auth.startDeviceAuthorization();
    expect(device).toMatchObject({
      userCode: 'ABCD-EFGH',
      verificationUrl: 'https://auth.jlr-vcdp.com/device?user_code=ABCD-EFGH',
      expiresInSeconds: 900,
      intervalSeconds: 5,
    });
    for (const [error, status] of [
      ['authorization_pending', 'pending'],
      ['slow_down', 'slow_down'],
      ['access_denied', 'denied'],
      ['expired_token', 'expired'],
    ] as const) {
      state.device = error;
      expect(await client.auth.pollDeviceToken(device)).toEqual({ status });
    }
  });

  it('reads the vehicles and categories from the token', async () => {
    const { signIn, state } = setup();
    state.claims = { vehicles: [VIN.toLowerCase(), 'nope', 7], categories: ['status'] };
    const { tokens } = await signIn();
    expect(tokens).toMatchObject({ vins: [VIN], categories: ['status'], expiresInSeconds: 300 });
    // 0 means it doesn't expire.
    expect(tokens.refreshExpiresInSeconds).toBeUndefined();
  });

  it('gives no vehicles when the token names none', async () => {
    const { signIn, state } = setup();
    state.claims = {};
    expect((await signIn()).tokens).toMatchObject({ vins: [], categories: [] });
  });

  it('refreshes, keeping the old refresh token if JLR sends no new one', async () => {
    const { client, signIn, state } = setup();
    const { tokens } = await signIn();
    const second = await client.auth.refresh(tokens.refreshToken);
    expect(second.refreshToken).not.toBe(tokens.refreshToken);
    state.tokenFields = { refresh_token: undefined, refresh_expires_in: 1_209_600 };
    const third = await client.auth.refresh(second.refreshToken);
    expect(third.refreshToken).toBe(second.refreshToken);
    expect(third.refreshExpiresInSeconds).toBe(1_209_600);
  });

  it('tells an ended sign-in from JLR being down', async () => {
    const { client, state, json } = setup();
    await expect(client.auth.refresh('spent')).rejects.toMatchObject({ kind: 'auth' });
    state.override = () => json(503, { error: 'invalid_grant' });
    await expect(client.auth.refresh('spent')).rejects.toMatchObject({ kind: 'upstream' });
    state.override = () => json(429, {}, { 'Retry-After': '30' });
    await expect(client.auth.refresh('spent')).rejects.toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 30,
    });
    state.override = () => {
      throw new TypeError('fetch failed');
    };
    await expect(client.auth.refresh('spent')).rejects.toMatchObject({ kind: 'upstream' });
  });

  it('calls nothing until the client id is set', async () => {
    const { client, state } = setup({ JLR_CLIENT_ID: '' });
    await expect(client.auth.startDeviceAuthorization()).rejects.toMatchObject({ kind: 'invalid' });
    expect(state.requests).toEqual([]);
  });
});

describe('JLR data', () => {
  it('flattens status into signals, dated by the report', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/status', {
      timestamp: '2026-12-09T11:30:00Z',
      Vehicle: {
        TraveledDistance: 12345000,
        Body: { Hood: { IsOpen: 'FALSE', IsLocked: null } },
        Powertrain: { FuelSystem: { Range: { value: 500, unit: 'km' } } },
        Features: ['x'],
      },
    });
    const status = await api.getStatus();
    expect(status.reportedAt).toBe('2026-12-09T11:30:00.000Z');
    expect(Object.fromEntries(status.signals)).toEqual({
      'Vehicle.TraveledDistance': { value: 12345000 },
      'Vehicle.Body.Hood.IsOpen': { value: 'FALSE' },
      'Vehicle.Powertrain.FuelSystem.Range': { value: 500, unit: 'km' },
    });
  });

  it('dates a location by its own fix', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/location', {
      timestamp: '2026-12-09T11:30:00Z',
      Vehicle: { CurrentLocation: { Latitude: 1.5, Timestamp: '2026-12-09T10:00:00Z' } },
    });
    expect(Object.fromEntries((await api.getLocation()).signals)).toEqual({
      'Vehicle.CurrentLocation.Latitude': { value: 1.5, timestamp: '2026-12-09T10:00:00.000Z' },
    });
  });

  it.each([
    ['wrapped', { value: '2026-12-09T10:00:00Z' }],
    ['epoch text', '1796810400000'],
    ['epoch', 1796810400000],
  ])('reads a fix time sent as %s', async (_form, Timestamp) => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/location', { Vehicle: { CurrentLocation: { Latitude: 1.5, Timestamp } } });
    expect(Object.fromEntries((await api.getLocation()).signals)).toEqual({
      'Vehicle.CurrentLocation.Latitude': { value: 1.5, timestamp: '2026-12-09T10:00:00.000Z' },
    });
  });

  it('keeps a fix time it cannot read, so the age is not taken from the answer', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/location', {
      timestamp: '2026-12-09T11:30:00Z',
      Vehicle: { CurrentLocation: { Latitude: 1.5, Longitude: 1, Timestamp: 'soon' } },
    });
    const location = locationFrom(new Signals(await api.getLocation()));
    expect(location).toMatchObject({ latitude: 1.5, locatedAt: null });
  });

  it.each([
    ['as text', { totalPages: '3', totalElements: '250' }, 100, 3, 250],
    ['without pages', { totalElements: 250 }, 100, 3, 250],
    ['not at all, on a full page', undefined, 100, 2, undefined],
    ['not at all, on a part page', undefined, 40, 1, 40],
  ])('reads page counts sent %s', async (_how, page, items, totalPages, totalJourneys) => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/journeys', { items: Array.from({ length: items }, () => ({})), page });
    const result = await api.listJourneys({ size: 100 });
    expect(result.totalPages).toBe(totalPages);
    expect(result.totalJourneys).toBe(totalJourneys);
  });

  it('answers an empty snapshot when the car has sent nothing', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('', { Vehicle: null });
    const vehicle = await api.getVehicle();
    expect(vehicle.reportedAt).toBeUndefined();
    expect(vehicle.signals.size).toBe(0);
  });

  it('lists journeys, leaving out what JLR does', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/journeys', {
      items: [
        {
          journeyId: 'j1',
          startTime: '2026-12-08T08:00:00Z',
          duration: 1800,
          distance: { value: 32.19, unit: 'km' },
          startLocation: { latitude: '1.5000', longitude: '-0.1200' },
          endLocation: { latitude: 'UNKNOWN', longitude: '0' },
        },
      ],
      page: { totalElements: 41, totalPages: 3, currentPage: 2, pageSize: 20 },
    });
    const from = new Date('2026-12-01T00:00:00.500Z');
    expect(await api.listJourneys({ page: 2, from })).toEqual({
      journeys: [
        {
          id: 'j1',
          startTime: '2026-12-08T08:00:00.000Z',
          duration: { value: 1800 },
          distance: { value: 32.19, unit: 'km' },
          startLocation: { latitude: 1.5, longitude: -0.12 },
        },
      ],
      page: 2,
      totalPages: 3,
      totalJourneys: 41,
    });
    expect(state.requests.at(-1)).toBe(
      'GET /v1/vehicles/{vin}/journeys?page=2&size=20&from=2026-12-01T00%3A00%3A00Z',
    );
  });

  it('refuses bad paging without calling JLR', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    const before = state.requests.length;
    await expect(api.listJourneys({ page: -1 })).rejects.toMatchObject({ kind: 'invalid' });
    await expect(api.listJourneys({ size: 101 })).rejects.toMatchObject({ kind: 'invalid' });
    expect(state.requests).toHaveLength(before);
  });

  it.each([
    [400, 'invalid'],
    [401, 'auth'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [500, 'upstream'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    const { signIn, state, json } = setup();
    const { api } = await signIn();
    state.data.set('/status', json(status, { detail: VIN }));
    await expect(api.getStatus()).rejects.toMatchObject({ kind });
  });

  it('treats an answer that is not JSON as upstream trouble', async () => {
    const { signIn, state } = setup();
    const { api } = await signIn();
    state.data.set('/status', new Response('<html>'));
    await expect(api.getStatus()).rejects.toMatchObject({ kind: 'upstream' });
  });

  it('stops calling, in every session, while JLR says to wait', async () => {
    const { client, signIn, state, json, clock, logger } = setup();
    const { api, session } = await signIn();
    state.data.set('/status', json(429, {}, { 'Retry-After': 'Wed, 09 Dec 2026 12:02:00 GMT' }));
    await expect(api.getStatus()).rejects.toMatchObject({ retryAfterSeconds: 120 });
    const calls = state.requests.length;
    clock.now += 60_000;
    const other = client.api(session, logger);
    await expect(other.getLocation()).rejects.toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 60,
    });
    expect(state.requests).toHaveLength(calls);
    clock.now += 60_000;
    state.data.set('/status', { Vehicle: {} });
    await expect(api.getStatus()).resolves.toBeDefined();
  });

  it('answers a DPoP nonce challenge once, then remembers the nonce', async () => {
    const { signIn, state } = setup();
    state.nonce = 'n1';
    const { api } = await signIn(); // one repeat, at the sign-in server
    state.data.set('/status', { Vehicle: {} });
    const before = state.requests.length;
    await api.getStatus(); // one repeat, at the data server
    expect(state.requests).toHaveLength(before + 2);
    await api.getStatus();
    expect(state.requests).toHaveLength(before + 3);
  });

  it('repeats every request that a new nonce catches in parallel', async () => {
    const { signIn, state } = setup();
    state.nonce = 'n1';
    const { api } = await signIn();
    state.data.set('/status', { Vehicle: {} });
    state.data.set('/location', { Vehicle: {} });
    await api.getStatus();
    state.nonce = 'n2';
    await expect(Promise.all([api.getStatus(), api.getLocation()])).resolves.toHaveLength(2);
  });

  it('logs no VIN, token or reading', async () => {
    const { client, signIn, state, lines, json } = setup();
    const { api, tokens } = await signIn();
    state.data.set('/status', { Vehicle: { TraveledDistance: 987654 } });
    await api.getStatus();
    state.data.set('/status', json(500, { detail: VIN }));
    await api.getStatus().catch(() => undefined);
    state.override = () => {
      throw new TypeError(`failed: https://example.com/${VIN}`);
    };
    await api.getStatus().catch(() => undefined);
    await client.auth.refresh(tokens.refreshToken).catch(() => undefined);
    const log = lines.join('\n');
    expect(log).toContain('"call":"status"');
    for (const secret of [VIN, tokens.accessToken, tokens.refreshToken, '987654']) {
      expect(log).not.toContain(secret);
    }
  });
});
