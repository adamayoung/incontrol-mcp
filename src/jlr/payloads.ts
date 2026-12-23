import { JlrError } from './errors.js';
import type {
  Coordinates,
  Journey,
  JourneyPage,
  Quantity,
  Signal,
  SignalSnapshot,
} from './types.js';

/** Deeper than any real answer; stops a malformed one exhausting the stack. */
const MAX_DEPTH = 20;

/**
 * Flatten JLR's nested answer into signals. A reading is either a bare value at its place in the
 * tree, or an object with a `value`. A `Timestamp` beside readings dates the ones around it.
 */
export function parseSnapshot(body: unknown): SignalSnapshot {
  if (!isObject(body)) throw new JlrError('upstream', 'Unexpected answer from JLR');
  const signals = new Map<string, Signal>();

  const walk = (node: unknown, name: string, timestamp: string | undefined, depth: number) => {
    if (isScalar(node)) {
      signals.set(name, { value: node, ...(timestamp === undefined ? {} : { timestamp }) });
      return;
    }
    if (!isObject(node) || depth > MAX_DEPTH) return;
    if ('value' in node) {
      if (!isScalar(node.value)) return;
      const own = isoTime(node.timestamp) ?? timestamp;
      signals.set(name, {
        value: node.value,
        ...(typeof node.unit === 'string' && node.unit !== 'none' ? { unit: node.unit } : {}),
        ...(own === undefined ? {} : { timestamp: own }),
      });
      return;
    }
    const own = isoTime(node.Timestamp) ?? timestamp;
    for (const [key, child] of Object.entries(node)) {
      if (key !== 'Timestamp') walk(child, `${name}.${key}`, own, depth + 1);
    }
  };
  walk(body.Vehicle, 'Vehicle', undefined, 0);

  const reportedAt = isoTime(body.timestamp);
  return { ...(reportedAt === undefined ? {} : { reportedAt }), signals };
}

export function parseJourneys(body: unknown, requestedPage: number): JourneyPage {
  if (!isObject(body) || !Array.isArray(body.items)) {
    throw new JlrError('upstream', 'Unexpected answer from JLR');
  }
  const journeys = body.items.filter(isObject).map(parseJourney);
  const page = isObject(body.page) ? body.page : {};
  return {
    journeys,
    page: count(page.currentPage) ?? requestedPage,
    totalPages: count(page.totalPages) ?? requestedPage + 1,
    totalJourneys: count(page.totalElements) ?? journeys.length,
  };
}

function parseJourney(item: Record<string, unknown>): Journey {
  return defined({
    id: typeof item.journeyId === 'string' ? item.journeyId : undefined,
    startTime: isoTime(item.startTime),
    endTime: isoTime(item.endTime),
    duration: quantity(item.duration),
    distance: quantity(item.distance),
    averageSpeed: quantity(item.averageSpeed),
    startLocation: coordinates(item.startLocation),
    endLocation: coordinates(item.endLocation),
    energyUsed: quantity(item.energyUsed),
  });
}

function quantity(value: unknown): Quantity | undefined {
  const source = isObject(value) ? value : { value };
  const amount = numeric(source.value);
  if (amount === undefined) return undefined;
  return { value: amount, ...(typeof source.unit === 'string' ? { unit: source.unit } : {}) };
}

function coordinates(value: unknown): Coordinates | undefined {
  if (!isObject(value)) return undefined;
  const latitude = numeric(value.latitude);
  const longitude = numeric(value.longitude);
  if (latitude === undefined || longitude === undefined) return undefined;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined;
  return { latitude, longitude };
}

/** JLR sends some numbers as text, coordinates among them. */
function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function isoTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function defined<T extends object>(value: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
