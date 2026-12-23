import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createJlrClient } from '../../src/jlr/client.js';
import { createLogger } from '../../src/util/logger.js';
import { ENV, VIN } from '../env.js';
import { fakeJlr } from '../jlr/fakeJlr.js';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

/** The server as src/index.ts builds it, with only JLR and the clock faked. */
function setup() {
  const lines: string[] = [];
  const clock = { now: Date.parse('2026-12-23T12:00:00Z') };
  const now = () => clock.now;
  const config = loadConfig(ENV);
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const { fetch, state } = fakeJlr({ clientKey: config.jlr.clientKey, now });
  const jlr = createJlrClient({ config: config.jlr, logger, fetch, now });
  return { app: createApp(config, { logger, jlr, now }), lines, clock, state };
}

type Setup = ReturnType<typeof setup>;

const post = (s: Setup, path: string, form: Record<string, unknown>) =>
  request(s.app).post(path).type('form').send(form);

const hidden = (html: string, name: string) =>
  new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];

/** Register, authorize, enter the passphrase and approve with JLR: what the last poll answers. */
async function approve(s: Setup) {
  const registered = await request(s.app)
    .post('/register')
    .send({ redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' });
  const client = registered.body.client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const page = await request(s.app)
    .get('/authorize')
    .query({
      response_type: 'code',
      client_id: client,
      redirect_uri: CLAUDE,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
  const login = await post(s, '/login', {
    request: hidden(page.text, 'request'),
    passphrase: ENV.SIGNIN_PASSPHRASE,
  });
  expect(login.text).toContain('ABCD-EFGH');
  const device = hidden(login.text, 'device');
  s.state.device = 'authorization_pending';
  expect((await post(s, '/login/poll', { device })).body.status).toBe('pending');
  s.state.device = 'approved';
  s.clock.now += 5_000;
  return { client, verifier, poll: await post(s, '/login/poll', { device }) };
}

const dataStatus = (s: Setup, token: string) =>
  request(s.app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${token}`)
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_data_status', arguments: {} },
    });

describe('from sign-in to a tool call', () => {
  it('signs in with JLR, reads the car, and carries on after a refresh', async () => {
    const s = setup();
    const { client, verifier, poll } = await approve(s);
    const first = await post(s, '/token', {
      grant_type: 'authorization_code',
      client_id: client,
      code: new URL(poll.body.redirect as string).searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: CLAUDE,
    });
    expect(first.status).toBe(200);

    // JLR answering proves the token, DPoP proof and VIN all reached it intact.
    s.state.data.set('/status', { timestamp: '2026-12-23T11:00:00Z', signals: [] });
    const call = await dataStatus(s, first.body.access_token as string);
    expect(call.status).toBe(200);
    expect(s.state.requests).toContain('GET /v1/vehicles/{vin}/status');

    const second = await post(s, '/token', {
      grant_type: 'refresh_token',
      client_id: client,
      refresh_token: first.body.refresh_token,
    });
    expect(second.status).toBe(200);
    s.clock.now += 3 * 60_000; // past the status cache's lifetime
    const again = await dataStatus(s, second.body.access_token as string);
    expect(again.body.result.isError).toBeUndefined();
    expect(s.state.requests.filter((r) => r.endsWith('/status'))).toHaveLength(2);

    const seen = [...s.lines, call.text, again.text].join('\n');
    for (const secret of [VIN, 'jlr-refresh-', 'device-code', first.body.access_token as string]) {
      expect(seen).not.toContain(secret);
    }
  });

  it("refuses a JLR sign-in that doesn't cover the allowed car", async () => {
    const s = setup();
    s.state.claims = { vehicles: ['SALTEST0000000001'], categories: ['status'] };
    expect((await approve(s)).poll.status).toBe(403);
  });
});
