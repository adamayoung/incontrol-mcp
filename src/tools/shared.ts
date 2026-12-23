import type { ToolContext } from '../mcp/context.js';
import type { CacheKind, Cached } from '../jlr/cache.js';
import { Signals } from '../vehicle/signals.js';
import type { SignalSnapshot } from '../jlr/types.js';

/** What every tool description says about the age of the data. */
export const AGE_NOTE =
  'This is what the car last reported, usually at the end of a trip, not a live reading: say how ' +
  'old it is (carReportedAt, ageMinutes). null and notReported mean the car did not say, never ' +
  'that all is well.';

function cached(
  context: ToolContext,
  kind: CacheKind,
  load: () => Promise<SignalSnapshot>,
): Promise<Cached<Signals>> {
  return context.cache.get({
    account: context.session.accountKey,
    kind,
    // Wrapped before it is kept, which drops the VIN and plate.
    load: async () => new Signals(await load()),
    // JLR answers with nothing until it has data for the car, which could be a minute later.
    keep: (signals) => signals.names.length > 0,
  });
}

/** The status snapshot. One JLR answer serves every status tool while it is cached. */
export function readStatus(context: ToolContext): Promise<Cached<Signals>> {
  return cached(context, 'status', () => context.jlr.getStatus());
}

export function readLocation(context: ToolContext): Promise<Cached<Signals>> {
  return cached(context, 'location', () => context.jlr.getLocation());
}

export function readDetails(context: ToolContext): Promise<Cached<Signals>> {
  return cached(context, 'vehicle', () => context.jlr.getVehicle());
}

/** When we asked JLR, and whether JLR is refusing newer answers. */
export function fetched(result: Cached<unknown>): Record<string, unknown> {
  return {
    fetchedAt: new Date(result.asOf).toISOString(),
    ...(result.stale
      ? {
          stale: true,
          staleNote: 'JLR is asking for fewer calls right now, so this is the last data fetched.',
        }
      : {}),
  };
}

/** How old a car's own report is, next to when we fetched it. */
export function freshness(
  result: Cached<Signals>,
  carReportedAt: string | null = result.value.reportedAt,
): Record<string, unknown> {
  const age =
    carReportedAt === null ? null : Math.round((Date.now() - Date.parse(carReportedAt)) / 60_000);
  return {
    carReportedAt,
    // The car's clock can run slightly ahead of ours.
    ageMinutes: age === null ? null : Math.max(0, age),
    ...fetched(result),
  };
}
