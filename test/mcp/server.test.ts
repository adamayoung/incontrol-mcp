import { describe, expect, it } from 'vitest';
import { JlrError, type JlrErrorKind } from '../../src/jlr/errors.js';
import { jsonResult, READ_ONLY, runTool } from '../../src/tools/result.js';
import type { ToolModule } from '../../src/tools/types.js';
import { audits, connect, expectNoSecrets, snapshot } from '../tools/harness.js';

/** The smallest useful tool: a cached status read. */
const probe: ToolModule = {
  name: 'probe',
  register(server, context) {
    server.registerTool('get_probe', { description: 'Probe', annotations: READ_ONLY }, () =>
      runTool(context, 'get_probe', async () => {
        const status = await context.cache.get({
          account: context.session.accountKey,
          kind: 'status',
          load: () => context.jlr.getStatus(),
        });
        return jsonResult(
          { reportedAt: status.value.reportedAt, stale: status.stale },
          { fromCache: status.fromCache },
        );
      }),
    );
  },
};

describe('MCP server', () => {
  it('runs a tool, audits it and reuses the cached answer', async () => {
    const { call, answers, calls, lines } = await connect({ modules: [probe] });
    answers.status = snapshot({ 'Vehicle.Body.Hood.IsOpen': 'FALSE' });
    expect((await call('get_probe')).structuredContent).toEqual({
      reportedAt: '2026-12-09T11:30:00Z',
      stale: false,
    });
    await call('get_probe');
    expect(calls).toEqual(['status']);
    expect(audits(lines)).toMatchObject([
      { tool: 'get_probe', outcome: 'ok', details: { fromCache: false } },
      { tool: 'get_probe', outcome: 'ok', details: { fromCache: true } },
    ]);
    expectNoSecrets(lines);
  });

  it('serves an old answer, marked stale, only while JLR is rate limiting', async () => {
    const { call, answers, clock } = await connect({ modules: [probe] });
    answers.status = snapshot({});
    await call('get_probe');
    clock.now += 60 * 60_000;
    answers.status = new JlrError('rate_limited', 'slow down');
    expect((await call('get_probe')).structuredContent).toMatchObject({ stale: true });
    answers.status = new JlrError('upstream', 'down');
    expect((await call('get_probe')).isError).toBe(true);
  });

  it.each<[JlrErrorKind, RegExp]>([
    ['auth', /reconnect/],
    ['forbidden', /data\.jlr\.com/],
    ['not_found', /no such data/],
    ['rate_limited', /in 30 seconds/],
    ['upstream', /Try again in a minute/],
  ])('explains a %s error', async (kind, message) => {
    const { call, answers, lines } = await connect({ modules: [probe] });
    answers.status = new JlrError(kind, 'internal detail', { retryAfterSeconds: 30 });
    const result = await call('get_probe');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(message);
    expect(JSON.stringify(result.content)).not.toContain('internal detail');
    expect(audits(lines)).toMatchObject([{ outcome: 'error', errorClass: kind }]);
  });
});
