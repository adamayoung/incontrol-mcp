import type { Coordinates, Journey } from '../jlr/types.js';
import { journeyMiles, journeyMph, litresUsed } from './units.js';

/** Longer than any single drive: the times are wrong. */
const MAX_HOURS = 48;

/** One journey as a tool result. JLR's id is left out: no other tool takes it. */
export function journeyFrom(journey: Journey) {
  const minutes = durationMinutes(journey);
  const distance = journeyMiles(journey.distance, minutes);
  return {
    startedAt: journey.startTime ?? null,
    endedAt: journey.endTime ?? null,
    minutes: minutes === null ? null : Math.round(minutes),
    miles: distance,
    averageMph: journeyMph(journey.averageSpeed),
    from: place(journey.startLocation),
    to: place(journey.endLocation),
    fuelLitres: litresUsed(journey.energyUsed),
  };
}

/** From the start and end times, which need no unit; JLR doesn't state the duration's. */
function durationMinutes({ startTime, endTime, duration }: Journey): number | null {
  const minutes =
    startTime !== undefined && endTime !== undefined
      ? (Date.parse(endTime) - Date.parse(startTime)) / 60_000
      : // Owners measured seconds.
        (duration?.value ?? NaN) / 60;
  return minutes >= 0 && minutes <= MAX_HOURS * 60 ? minutes : null;
}

function place(at: Coordinates | undefined): Coordinates | null {
  // 0,0 is a receiver without a fix.
  return at === undefined || (at.latitude === 0 && at.longitude === 0) ? null : at;
}

/** Sorts newest first. Journeys JLR gives no start time go last. */
export function newestFirst(journeys: readonly Journey[]): Journey[] {
  const started = ({ startTime }: Journey) => (startTime === undefined ? 0 : Date.parse(startTime));
  return [...journeys].sort((a, b) => started(b) - started(a));
}

const LONDON = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  hourCycle: 'h23',
});

/** Midnight UK time at the start of a `YYYY-MM-DD` date, or `days` after it. */
export function ukMidnight(date: string, days = 0): Date | null {
  const utc = new Date(`${date}T00:00:00Z`);
  // Date rolls 30 February over to March.
  if (Number.isNaN(utc.getTime()) || utc.toISOString().slice(0, 10) !== date) return null;
  utc.setUTCDate(utc.getUTCDate() + days);
  // In summer, midnight UTC is 01:00 in London, so London's midnight is an hour earlier.
  return new Date(utc.getTime() - Number(LONDON.format(utc)) * 3_600_000);
}
