import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { JlrCache } from '../../src/jlr/cache.js';
import { JlrError } from '../../src/jlr/errors.js';
import { JlrSession } from '../../src/jlr/session.js';
import type { JlrApi, JourneyPage, JourneyQuery, SignalSnapshot } from '../../src/jlr/types.js';
import type { ToolContext } from '../../src/mcp/context.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { defaultToolModules, type ToolModule } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { VIN } from '../env.js';

export const ACCESS_TOKEN = 'jlr-access-test';

/** What each JLR read answers next: a value, or an error to throw. Unset means `not_found`. */
export interface JlrAnswers {
  vehicle?: SignalSnapshot | JlrError;
  status?: SignalSnapshot | JlrError;
  location?: SignalSnapshot | JlrError;
  /** A function answers by query, e.g. a different page each time. */
  journeys?: JourneyPage | JlrError | ((query?: JourneyQuery) => JourneyPage);
}

/** Build a snapshot from plain values, e.g. `snapshot({ 'Vehicle.Body.Hood.IsOpen': 'FALSE' })`. */
export function snapshot(
  values: Record<string, string | number | boolean>,
  reportedAt: string | undefined = '2026-12-09T11:30:00Z',
): SignalSnapshot {
  return {
    ...(reportedAt === undefined ? {} : { reportedAt }),
    signals: new Map(Object.entries(values).map(([name, value]) => [name, { value }])),
  };
}

/**
 * An MCP client connected in memory to a server with every tool (or `modules`), over a fake JLR.
 * Set `answers`; `calls` lists what the tools asked JLR for. The cache and clock are shared across
 * `call`s, as in the real server.
 */
export async function connect(
  options: { modules?: readonly ToolModule[]; categories?: string[]; now?: number } = {},
) {
  const answers: JlrAnswers = {};
  const calls: string[] = [];
  const journeyQueries: (JourneyQuery | undefined)[] = [];
  const answer = <T>(name: string, value: T | JlrError | undefined): Promise<T> => {
    calls.push(name);
    if (value === undefined) return Promise.reject(new JlrError('not_found', 'No answer set'));
    return value instanceof JlrError ? Promise.reject(value) : Promise.resolve(value);
  };
  const jlr: JlrApi = {
    getVehicle: () => answer('vehicle', answers.vehicle),
    getStatus: () => answer('status', answers.status),
    getLocation: () => answer('location', answers.location),
    listJourneys: (query) => {
      journeyQueries.push(query);
      const { journeys } = answers;
      return answer('journeys', typeof journeys === 'function' ? journeys(query) : journeys);
    },
  };

  const clock = { now: options.now ?? Date.parse('2026-12-09T12:00:00Z') };
  const lines: string[] = [];
  const context: ToolContext = {
    session: new JlrSession(ACCESS_TOKEN, VIN, options.categories ?? ['status', 'position']),
    jlr,
    cache: new JlrCache({ now: () => clock.now }),
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    client: { auth: 'oauth', id: 'test-client', name: 'Test' },
  };
  const server = createMcpServer(context, options.modules ?? defaultToolModules);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });

  return { client, call, answers, calls, journeyQueries, clock, lines };
}

export const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === 'audit');

/** Fails if a log line holds the VIN, the token or anything in `extra` (e.g. a coordinate). */
export function expectNoSecrets(lines: string[], extra: string[] = []): void {
  const log = lines.map((line) => line.replace(/"time":"[^"]*",?/, '')).join('\n');
  for (const secret of [VIN, ACCESS_TOKEN, ...extra]) {
    if (log.includes(secret)) throw new Error(`log contains ${secret}`);
  }
}
