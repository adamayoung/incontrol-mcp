import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JlrError } from '../../src/jlr/errors.js';
import { VIN } from '../env.js';
import { locationSnapshot, PLATE, statusSnapshot, vehicleSnapshot } from '../vehicle/fixtures.js';
import { audits, connect as connectAt, expectNoSecrets, snapshot } from './harness.js';

const NOW = Date.parse('2026-12-23T09:15:00Z');
const STATUS_TOOLS = ['get_security_status', 'get_fuel_and_range', 'get_vehicle_health'];

beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

async function connect(options: Parameters<typeof connectAt>[0] = {}) {
  const connection = await connectAt({ now: NOW, ...options });
  Object.assign(connection.answers, {
    vehicle: vehicleSnapshot(),
    status: statusSnapshot(),
    location: locationSnapshot(),
    journeys: { journeys: [], page: 0, totalPages: 0, totalJourneys: 0 },
  });
  return connection;
}

const text = (result: unknown) => JSON.stringify(result);

describe('every tool', () => {
  it('is read-only, answers, and keeps the VIN and plate out of results and logs', async () => {
    const { client, call, lines } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      ['get_data_status', 'get_location', 'get_vehicle', 'list_journeys', ...STATUS_TOOLS].sort(),
    );
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      const result = await call(tool.name);
      expect(result.isError).toBeFalsy();
      expect(text(result)).not.toContain(VIN);
      expect(text(result)).not.toContain(PLATE);
    }
    expect(audits(lines)).toHaveLength(tools.length);
    expectNoSecrets(lines, [PLATE, '51.5007', '0.1246', 'armed', '40000']);
  });

  it('passes JLR failures on as errors that say what to do', async () => {
    const { call, answers } = await connect();
    answers.status = new JlrError('auth', 'x');
    expect(text(await call('get_fuel_and_range'))).toMatch(/reconnect/);
    answers.status = new JlrError('forbidden', 'x');
    const refused = await call('get_security_status');
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/data\.jlr\.com/);
  });
});

describe('status tools', () => {
  it('share one JLR call, and say how old the car’s report is', async () => {
    const { call, calls } = await connect();
    for (const tool of [...STATUS_TOOLS, 'get_data_status']) {
      const { structuredContent } = await call(tool);
      expect(structuredContent).toMatchObject({
        carReportedAt: '2026-12-23T08:15:00.000Z',
        ageMinutes: 60,
        fetchedAt: '2026-12-23T09:15:00.000Z',
      });
    }
    expect(calls).toEqual(['status']);
  });

  it('serve the last answer, marked stale, while JLR is rate limiting', async () => {
    const { call, answers, clock } = await connect();
    await call('get_fuel_and_range');
    clock.now += 60 * 60_000;
    vi.setSystemTime(clock.now);
    answers.status = new JlrError('rate_limited', 'x', { retryAfterSeconds: 60 });
    expect((await call('get_fuel_and_range')).structuredContent).toMatchObject({
      fuelPercent: 60,
      stale: true,
      ageMinutes: 120,
    });
  });

  it('answer for a car that sends nothing', async () => {
    const { call, answers } = await connect();
    answers.status = { signals: new Map() };
    for (const tool of STATUS_TOOLS) {
      const result = await call(tool);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ carReportedAt: null, ageMinutes: null });
    }
  });
});

describe('get_vehicle', () => {
  const noFuelType = () => vehicleSnapshot({ 'Vehicle.Powertrain.FuelType': undefined });

  it('takes the maker’s fuel type without reading the status', async () => {
    const { call, calls } = await connect();
    expect((await call('get_vehicle')).structuredContent).toMatchObject({ fuelType: 'diesel' });
    expect(calls).toEqual(['vehicle']);
  });

  it('works out a diesel from its AdBlue when the maker gives no fuel type', async () => {
    const { call, answers } = await connect();
    answers.vehicle = noFuelType();
    expect((await call('get_vehicle')).structuredContent).toMatchObject({ fuelType: 'diesel' });
  });

  it('still answers when the status cannot be read', async () => {
    const { call, answers } = await connect();
    answers.vehicle = noFuelType();
    answers.status = new JlrError('forbidden', 'x');
    const result = await call('get_vehicle');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ model: 'Discovery Sport', fuelType: null });
  });
});

describe('get_location', () => {
  it('dates the position by its own fix', async () => {
    const { call } = await connect();
    expect((await call('get_location')).structuredContent).toMatchObject({
      located: true,
      latitude: 51.5007,
      longitude: -0.1246,
      carReportedAt: '2026-12-23T08:14:30.000Z',
    });
  });

  it('explains the missing declaration', async () => {
    const { call, answers } = await connect();
    answers.location = new JlrError('forbidden', 'x');
    const result = await call('get_location');
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/declaration/);
  });

  it('says so when there is no fix', async () => {
    const { call, answers } = await connect();
    answers.location = locationSnapshot({ 'Vehicle.CurrentLocation': undefined });
    expect((await call('get_location')).structuredContent).toMatchObject({ located: false });
  });
});

describe('get_data_status', () => {
  it('lists signal names, never values, and the ones it could not read', async () => {
    const { call, answers } = await connect();
    answers.status = statusSnapshot({ 'Vehicle.Body.Roof.IsOpen': 'AJAR' });
    const { structuredContent } = await call('get_data_status');
    expect(structuredContent).toMatchObject({
      statusAllowed: true,
      permittedCategories: ['status', 'position'],
      unrecognisedSignals: ['Vehicle.Body.Roof.IsOpen'],
    });
    expect(text(structuredContent)).toContain('Vehicle.TraveledDistance');
    expect(text(structuredContent)).not.toMatch(/AJAR|64373760/);
  });

  it('still lists the categories when JLR refuses the readings', async () => {
    const { call, answers } = await connect({ categories: ['position'] });
    answers.status = new JlrError('forbidden', 'x');
    const result = await call('get_data_status');
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      statusAllowed: false,
      permittedCategories: ['position'],
    });
  });

  it('asks again after an empty answer instead of keeping it for a day', async () => {
    const { call, answers } = await connectAt();
    answers.vehicle = snapshot({});
    expect((await call('get_vehicle')).structuredContent).toMatchObject({ brand: null });
    answers.vehicle = snapshot({ 'Vehicle.VehicleIdentification.Brand': 'Land Rover' });
    expect((await call('get_vehicle')).structuredContent).toMatchObject({ brand: 'Land Rover' });
  });
});
