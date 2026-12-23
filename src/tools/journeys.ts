import { z } from 'zod';
import type { Cached } from '../jlr/cache.js';
import { isJlrError, JlrError } from '../jlr/errors.js';
import type { JourneyPage } from '../jlr/types.js';
import type { ToolContext } from '../mcp/context.js';
import { journeyFrom, newestFirst, ukMidnight } from '../vehicle/journeys.js';
import { errorResult, jsonResult, READ_ONLY, runTool } from './result.js';
import { fetched } from './shared.js';
import type { ToolModule } from './types.js';

/** JLR's largest page, so most questions take one call. */
const PAGE_SIZE = 100;
/** Pages read to find the newest journeys when JLR doesn't say how many there are. */
const MAX_PAGES = 20;
/** At most half a page: the newest journeys are then always on the last two pages. */
const MAX_LIMIT = 50;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

interface Period {
  from?: Date;
  to?: Date;
}

function periodOf(from: string | undefined, to: string | undefined): Period {
  const start = from === undefined ? undefined : ukMidnight(from);
  const end = to === undefined ? undefined : ukMidnight(to, 1);
  if (start === null || end === null) throw new JlrError('invalid', 'That date does not exist.');
  if (start !== undefined && end !== undefined && start >= end) {
    throw new JlrError('invalid', 'from must not be after to.');
  }
  return {
    ...(start === undefined ? {} : { from: start }),
    // JLR includes the end itself, and midnight belongs to the next day.
    ...(end === undefined ? {} : { to: new Date(end.getTime() - 1000) }),
  };
}

function readPage(
  context: ToolContext,
  { from, to }: Period,
  page: number,
): Promise<Cached<JourneyPage>> {
  return context.cache.get({
    account: context.session.accountKey,
    kind: 'journeys',
    key: [page, from?.toISOString() ?? '', to?.toISOString() ?? ''].join('|'),
    load: () =>
      context.jlr.listJourneys({
        page,
        size: PAGE_SIZE,
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      }),
  });
}

/**
 * The pages holding the newest journeys. JLR lists oldest first by all accounts but doesn't
 * document it, so the first page's own order decides which end to read.
 */
async function newestPages(
  context: ToolContext,
  period: Period,
  limit: number,
): Promise<Cached<JourneyPage>[]> {
  const first = await readPage(context, period, 0);
  const { journeys, totalPages } = first.value;
  if (totalPages <= 1 || newestFirst(journeys)[0] === journeys[0]) return [first];
  let index = totalPages - 1;
  let last = await readPage(context, period, index);
  for (let reads = 2; last.value.totalPages > index + 1; reads += 1) {
    if (reads >= MAX_PAGES) {
      throw new JlrError(
        'invalid',
        'Too many journeys to find the newest. Ask for a shorter period with from and to.',
      );
    }
    index = last.value.totalPages - 1;
    last = await readPage(context, period, index);
  }
  if (last.value.journeys.length >= limit) return [last];
  return [last, index === 1 ? first : await readPage(context, period, index - 1)];
}

export const journeyTools: ToolModule = {
  name: 'journeys',
  register(server, context) {
    server.registerTool(
      'list_journeys',
      {
        title: 'List journeys',
        description:
          'Journeys the car has made, newest first: start and end time (UTC), minutes, miles, ' +
          'average speed (mph), where it started and ended (latitude and longitude) and fuel ' +
          'used, if the maker sends it. from and to pick days, in UK time. A journey appears ' +
          'some minutes after it ends, sometimes later, and older ones may not be kept, so a ' +
          'missing journey does not mean the car was not driven. totalJourneys counts all that ' +
          'match; milesListed adds up only the ones listed. null means not reported.',
        inputSchema: {
          from: day.optional().describe('First day, YYYY-MM-DD. Default: as far back as there is.'),
          to: day.optional().describe('Last day, YYYY-MM-DD, included. Default: today.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(MAX_LIMIT)
            .optional()
            .describe(`How many journeys, newest first. Default 10, at most ${MAX_LIMIT}.`),
        },
        annotations: READ_ONLY,
      },
      ({ from, to, limit = 10 }) =>
        runTool(context, 'list_journeys', async () => {
          try {
            const pages = await newestPages(context, periodOf(from, to), limit);
            const journeys = newestFirst(pages.flatMap((page) => page.value.journeys))
              .slice(0, limit)
              .map(journeyFrom);
            // The answer is as old as its oldest page.
            const oldest = pages.reduce((a, b) => (b.asOf < a.asOf ? b : a));
            const stale = pages.some((page) => page.stale);
            const distances = journeys.flatMap(({ miles }) => (miles === null ? [] : [miles]));
            return jsonResult(
              {
                journeys,
                listed: journeys.length,
                // The newest page knows best, and may be the only one that can tell.
                totalJourneys: pages[0]?.value.totalJourneys ?? null,
                milesListed:
                  distances.length === 0
                    ? null
                    : Math.round(distances.reduce((sum, miles) => sum + miles, 0) * 10) / 10,
                ...(journeys.length === 0
                  ? { note: 'JLR has no journeys for this period. It may not keep older ones.' }
                  : {}),
                ...fetched({ ...oldest, stale }),
              },
              // Counts only: where and when the car went never goes in the audit log.
              {
                journeys: journeys.length,
                pages: pages.length,
                fromCache: pages.every((page) => page.fromCache),
                stale,
              },
            );
          } catch (error) {
            if (isJlrError(error, 'not_found')) {
              return errorResult(
                'JLR’s journeys service has nothing at this address right now. Since 16 December ' +
                  '2026 other owners have had this answer for every car, so it is probably a ' +
                  'fault at JLR, not with this car or its settings. The other tools still work.',
                'not_found',
              );
            }
            if (isJlrError(error, 'forbidden')) {
              return errorResult(
                'JLR does not allow journeys for this car. At data.jlr.com, the user can check ' +
                  'that the credential includes the Journeys category and that the car’s ' +
                  'declaration is complete. The other tools may still work.',
                'forbidden',
              );
            }
            throw error;
          }
        }),
    );
  },
};
