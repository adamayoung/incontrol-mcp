import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import type { JlrApi } from '../../src/jlr/types.js';
import { TokenSealer } from '../../src/oauth/sealer.js';
import type { ToolModule } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { ENV, VIN } from '../env.js';
import { fakeJlrAuth, OTHER_VIN } from '../oauth/fakeJlrAuth.js';
import { audits } from '../tools/harness.js';

const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';

/** Names the session that reached it, after a moment, so that requests can overlap. */
const whoami: ToolModule = {
  name: 'whoami',
  register(server, { session }) {
    server.registerTool('whoami', {}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { content: [], structuredContent: { accessToken: session.accessToken } };
    });
  },
};

function setup(env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = [];
  const config = loadConfig({ ...ENV, ...env });
  const app = createApp(config, {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    jlr: { auth: fakeJlrAuth().auth, api: () => ({}) as JlrApi },
    toolModules: [whoami],
  });
  const sealer = new TokenSealer(config.oauth.tokenKey);
  const token = (at: string, vin = VIN) =>
    sealer.seal('access', { cid: 'test', exp: Date.now() / 1000 + 600, v: vin, at, c: [] });
  return { app, lines, token };
}

type Setup = ReturnType<typeof setup>;

const legacy = (s: Setup, token: string, method: string, params: object = {}) =>
  request(s.app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${token}`)
    .send({ jsonrpc: '2.0', id: 1, method, params });

function modern(s: Setup, token: string | undefined, method: string, params: object = {}) {
  const call = request(s.app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', MODERN)
    .set('Mcp-Method', method);
  if ('name' in params) call.set('Mcp-Name', String(params.name));
  if (token !== undefined) call.set('Authorization', `Bearer ${token}`);
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  return call.send({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } });
}

const initialize = {
  protocolVersion: LEGACY,
  capabilities: {},
  clientInfo: { name: 'test', version: '0.0.0' },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('protocol versions', () => {
  it('answers older clients in plain JSON', async () => {
    const s = setup();
    const token = s.token('jlr-a');
    const opened = await legacy(s, token, 'initialize', initialize);
    expect(opened.body.result).toMatchObject({
      protocolVersion: LEGACY,
      capabilities: { tools: { listChanged: false } },
    });
    const listed = await legacy(s, token, 'tools/list');
    expect(listed.body.result.tools).toHaveLength(1);
    const called = await legacy(s, token, 'tools/call', { name: 'whoami', arguments: {} });
    expect(called.body.result.structuredContent).toEqual({ accessToken: 'jlr-a' });
    for (const res of [opened, listed, called]) {
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
    }
  });

  it('answers clients on the 2026-07-28 protocol, with the same limits and audit', async () => {
    const s = setup({ READ_CALLS_PER_MINUTE: '1' });
    const token = s.token('jlr-a');
    const found = await modern(s, token, 'server/discover');
    expect(found.body.result).toMatchObject({
      supportedVersions: [MODERN],
      capabilities: { tools: { listChanged: false } },
    });
    expect((await modern(s, token, 'tools/list')).body.result.tools).toHaveLength(1);
    const call = { name: 'whoami', arguments: {} };
    const called = await modern(s, token, 'tools/call', call);
    expect(called.headers['content-type']).toMatch(/^application\/json/);
    expect(called.body.result.structuredContent).toEqual({ accessToken: 'jlr-a' });
    expect((await modern(s, token, 'tools/call', call)).body.result.isError).toBe(true);
    expect(audits(s.lines)).toMatchObject([
      { tool: 'whoami', outcome: 'ok' },
      { tool: 'whoami', errorClass: 'rate_limited' },
    ]);
  });

  it('needs a token for the allowed car on either protocol', async () => {
    const s = setup();
    for (const token of [undefined, 'nonsense']) {
      const res = await modern(s, token, 'server/discover');
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    }
    const other = s.token('jlr-a', OTHER_VIN);
    expect((await modern(s, other, 'server/discover')).status).toBe(403);
    expect((await legacy(s, other, 'initialize', initialize)).status).toBe(403);
  });

  it('keeps requests that overlap apart', async () => {
    const s = setup();
    const call = { name: 'whoami', arguments: {} };
    const owners = Array.from({ length: 8 }, (_, i) => `jlr-${i}`);
    const answers = await Promise.all(
      owners.map((at, i) => (i % 2 === 0 ? modern : legacy)(s, s.token(at), 'tools/call', call)),
    );
    expect(answers.map((res) => res.body.result.structuredContent as unknown)).toEqual(
      owners.map((accessToken) => ({ accessToken })),
    );
  });

  it('ends a subscription at once, since it would outlive the token', async () => {
    const s = setup();
    const res = await modern(s, s.token('jlr-a'), 'subscriptions/listen', {
      notifications: { toolsListChanged: true },
    }).timeout(2_000);
    expect(res.status).toBe(200);
  });

  it('refuses bad requests without logging the token or writing to the console', async () => {
    const written = (['debug', 'log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const s = setup();
    const token = s.token('jlr-secret');
    const unknown = { name: 'nope', arguments: {} };
    expect((await legacy(s, token, 'tools/call', unknown)).body.error.code).toBe(-32602);
    expect((await modern(s, token, 'tools/call', unknown)).body.error.code).toBe(-32602);

    const post = () => request(s.app).post('/mcp').set('Authorization', `Bearer ${token}`);
    expect((await post().type('text/plain').send('{}')).status).toBe(415);
    expect((await post().type('json').send('{')).status).toBe(400);
    expect((await post().send({ x: 'x'.repeat(1_100_000) })).status).toBe(413);
    const mismatch = post().set('MCP-Protocol-Version', MODERN).set('Mcp-Method', 'tools/list');
    expect((await mismatch.send({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(400);

    const renamed = modern(s, token, 'tools/call', { name: 'whoami', arguments: {} });
    expect((await renamed.set('Mcp-Name', VIN)).status).toBe(400);
    expect(s.lines.join()).toContain('Rejected inbound request');

    for (const spy of written) expect(spy).not.toHaveBeenCalled();
    for (const secret of [token, 'jlr-secret', VIN]) expect(s.lines.join()).not.toContain(secret);
  });

  it.each([
    ['older', undefined, 'legacy'],
    ['current', { mode: 'auto' as const }, 'modern'],
  ])('works with the SDK client on the %s protocol', async (_name, versionNegotiation, era) => {
    const s = setup();
    const http = s.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => http.once('listening', resolve));
    const { port } = http.address() as AddressInfo;
    const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${s.token('jlr-a')}` } },
        }),
      );
      expect(client.getProtocolEra()).toBe(era);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['whoami']);
      const result = await client.callTool({ name: 'whoami', arguments: {} });
      expect(result.structuredContent).toEqual({ accessToken: 'jlr-a' });
    } finally {
      await client.close();
      http.closeAllConnections();
      http.close();
    }
  });
});
