import { describe, expect, it } from 'vitest';
import { JlrError } from '../../src/jlr/errors.js';
import { parseJourneys } from '../../src/jlr/payloads.js';
import type { Journey, JourneyPage, JourneyQuery } from '../../src/jlr/types.js';
import { journeyFrom, ukMidnight } from '../../src/vehicle/journeys.js';
import { audits, connect, expectNoSecrets } from './harness.js';

const HOUR = 3_600_000;
const FIRST = Date.parse('2026-11-01T08:00:00Z');

/** Journey `n`, one every hour from FIRST: 20 miles in 30 minutes. */
const journey = (n: number): Journey => ({
  id: `journey-${n}`,
  startTime: new Date(FIRST + n * HOUR).toISOString(),
  endTime: new Date(FIRST + n * HOUR + HOUR / 2).toISOString(),
  duration: { value: 1800 },
  distance: { value: 32.19, unit: 'km' },
  averageSpeed: { value: 64.37, unit: 'km/h' },
  startLocation: { latitude: 1.5, longitude: -0.12 },
  endLocation: { latitude: 1.6, longitude: -0.13 },
});
const startOf = (n: number) => journey(n).startTime;

/** JLR's answers for a car with `total` journeys. */
const pagesOf =
  (total: number, order: 'oldest' | 'newest' = 'oldest') =>
  ({ page = 0, size = 20 }: JourneyQuery = {}): JourneyPage => {
    const all = Array.from({ length: total }, (_, n) => journey(n));
    if (order === 'newest') all.reverse();
    return {
      journeys: all.slice(page * size, (page + 1) * size),
      page,
      totalPages: Math.ceil(total / size),
      totalJourneys: total,
    };
  };

type Listed = { journeys: { startedAt: string }[] };
const starts = (result: object) =>
  (result as { structuredContent: Listed }).structuredContent.journeys.map(
    ({ startedAt }) => startedAt,
  );

describe('list_journeys', () => {
  it('lists the newest first, in miles, from one cached call', async () => {
    const { call, answers, calls, lines } = await connect();
    answers.journeys = pagesOf(3);
    const result = await call('list_journeys', { limit: 2 });
    expect(starts(result)).toEqual([startOf(2), startOf(1)]);
    expect(result.structuredContent).toMatchObject({
      listed: 2,
      totalJourneys: 3,
      milesListed: 40,
      fetchedAt: '2026-12-09T12:00:00.000Z',
    });
    expect((result.structuredContent as Listed).journeys[0]).toEqual({
      startedAt: startOf(2),
      endedAt: '2026-11-01T10:30:00.000Z',
      minutes: 30,
      miles: 20,
      averageMph: 40,
      from: { latitude: 1.5, longitude: -0.12 },
      to: { latitude: 1.6, longitude: -0.13 },
      fuelLitres: null,
    });
    await call('list_journeys');
    expect(calls).toEqual(['journeys']);
    expect(audits(lines)).toHaveLength(2);
    expectNoSecrets(lines, ['-0.12', '2026-11-01', 'journey-2']);
  });

  it.each([
    [250, [0, 2]],
    [205, [0, 2, 1]],
    [105, [0, 1]],
  ])('finds the newest of %i journeys on the last pages', async (total, pages) => {
    const { call, answers, journeyQueries } = await connect();
    answers.journeys = pagesOf(total);
    const newest = Array.from({ length: 10 }, (_, n) => startOf(total - 1 - n));
    expect(starts(await call('list_journeys'))).toEqual(newest);
    expect(journeyQueries.map((query) => query?.page)).toEqual(pages);
  });

  it('copes if JLR lists the newest first', async () => {
    const { call, answers, calls } = await connect();
    answers.journeys = pagesOf(250, 'newest');
    expect(starts(await call('list_journeys', { limit: 1 }))).toEqual([startOf(249)]);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [250, [0, 1, 2], 250],
    [200, [0, 1, 2], 200],
  ])('reads on to the newest of %i when JLR gives no counts', async (total, pages, counted) => {
    const { call, answers, journeyQueries } = await connect();
    answers.journeys = (query) => {
      const { journeys, page } = pagesOf(total)(query);
      return parseJourneys({ items: journeys }, page, 100);
    };
    const result = await call('list_journeys', { limit: 1 });
    expect(starts(result)).toEqual([startOf(total - 1)]);
    expect(result.structuredContent).toMatchObject({ totalJourneys: counted });
    expect(journeyQueries.map((query) => query?.page)).toEqual(pages);
  });

  it('gives up on an endless list instead of calling old journeys the newest', async () => {
    const { call, answers, calls } = await connect();
    answers.journeys = ({ page = 0 } = {}) =>
      parseJourneys({ items: pagesOf(100)({ size: 100 }).journeys }, page, 100);
    const result = await call('list_journeys');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/shorter period/);
    expect(calls).toHaveLength(20);
  });

  it('asks for whole UK days', async () => {
    const { call, answers, journeyQueries } = await connect();
    answers.journeys = pagesOf(0);
    const result = await call('list_journeys', { from: '2026-10-25', to: '2026-10-25' });
    // The clocks go back that day, so it is 25 hours long.
    expect(journeyQueries[0]).toMatchObject({
      from: new Date('2026-10-24T23:00:00Z'),
      to: new Date('2026-10-25T23:59:59Z'),
    });
    expect(result.structuredContent).toMatchObject({ listed: 0, milesListed: null });
    expect(JSON.stringify(result)).toMatch(/no journeys for this period/);
  });

  it('refuses impossible periods without calling JLR', async () => {
    const { call, calls } = await connect();
    for (const period of [{ from: '2026-02-30' }, { from: '2026-12-02', to: '2026-12-01' }]) {
      expect((await call('list_journeys', period)).isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('explains a 404 and a refusal', async () => {
    const { call, answers } = await connect();
    answers.journeys = new JlrError('not_found', 'x');
    expect(JSON.stringify(await call('list_journeys'))).toMatch(/probably a fault at JLR/);
    answers.journeys = new JlrError('forbidden', 'x');
    expect(JSON.stringify(await call('list_journeys'))).toMatch(/Journeys category/);
  });
});

describe('journeyFrom', () => {
  it('drops a distance no car could cover in the time, such as metres labelled km', () => {
    const metres = { ...journey(0), distance: { value: 32_190, unit: 'km' } };
    expect(journeyFrom(metres).miles).toBeNull();
    const short = { ...journey(0), distance: { value: 2000, unit: 'km' } };
    expect(journeyFrom(short).miles).toBeNull();
  });

  it('drops a distance it has no time to check against', () => {
    expect(journeyFrom({ distance: { value: 3200, unit: 'km' } }).miles).toBeNull();
  });

  it('reads miles, litres and a bare duration, and refuses kWh and unknown units', () => {
    const { startTime, endTime, ...rest } = journey(0);
    expect(startTime && endTime).toBeTruthy();
    expect(
      journeyFrom({
        ...rest,
        distance: { value: 20, unit: 'mi' },
        energyUsed: { value: 2.04, unit: 'litres' },
      }),
    ).toMatchObject({ startedAt: null, minutes: 30, miles: 20, fuelLitres: 2 });
    expect(
      journeyFrom({
        distance: { value: 20, unit: 'furlongs' },
        energyUsed: { value: 8.3, unit: 'kWh' },
      }),
    ).toMatchObject({ minutes: null, miles: null, fuelLitres: null, from: null });
  });
});

describe('ukMidnight', () => {
  it('follows the clocks', () => {
    expect(ukMidnight('2026-12-01')?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(ukMidnight('2026-07-01')?.toISOString()).toBe('2026-06-30T23:00:00.000Z');
    expect(ukMidnight('2026-03-29', 1)?.toISOString()).toBe('2026-03-29T23:00:00.000Z');
    expect(ukMidnight('2026-02-30')).toBeNull();
  });
});
