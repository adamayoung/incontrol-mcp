import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { JlrError } from '../../src/jlr/errors.js';
import type { ToolModule } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { ENV, VIN } from '../env.js';
import { fakeJlrAuth, OTHER_VIN } from './fakeJlrAuth.js';

const BASE = ENV.PUBLIC_URL;
const RESOURCE = `${BASE}/mcp`;
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const PASSPHRASE = ENV.SIGNIN_PASSPHRASE;

/** One tool that shows which session reached it. */
const whoami: ToolModule = {
  name: 'whoami',
  register(server, { session, client }) {
    server.registerTool('whoami', {}, () => ({
      content: [],
      structuredContent: {
        ours: session.vin === VIN,
        accessToken: session.accessToken,
        categories: [...session.categories],
        client: client?.name,
      },
    }));
  },
};

/** The whole app over a fake JLR. */
function setup(env: NodeJS.ProcessEnv = {}, jlr = fakeJlrAuth()) {
  const lines: string[] = [];
  const clock = { now: Date.parse('2026-12-23T12:00:00Z') };
  const app = createApp(loadConfig({ ...ENV, AUTH_FAILURE_LIMIT: '3', ...env }), {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    jlr: {
      auth: jlr.auth,
      api: () => {
        const none = () => Promise.reject(new JlrError('not_found', 'No data in this test'));
        return { getVehicle: none, getStatus: none, getLocation: none, listJourneys: none };
      },
    },
    toolModules: [whoami],
    now: () => clock.now,
  });
  return { app, lines, clock, jlr: jlr.state, fake: jlr };
}

type Setup = ReturnType<typeof setup>;

const post = (s: Setup, path: string, form: Record<string, unknown>) =>
  request(s.app).post(path).type('form').send(form);

const mcp = (s: Setup, token: string) =>
  request(s.app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${token}`)
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'whoami', arguments: {} },
    });

const register = (s: Setup, redirectUris = [CLAUDE]) =>
  request(s.app).post('/register').send({
    redirect_uris: redirectUris,
    client_name: 'Claude',
    token_endpoint_auth_method: 'none',
  });

function hidden(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (value === undefined) throw new Error(`no ${name} field`);
  return value;
}

/** Register, authorize and enter the passphrase: the approve page. */
async function start(
  s: Setup,
  passphrase = PASSPHRASE,
  callback = CLAUDE,
  scope?: string,
  state = 'xyz',
) {
  const client = (await register(s, [callback])).body.client_id as string;
  const verifier = randomBytes(32).toString('base64url');
  const page = await request(s.app)
    .get('/authorize')
    .query({
      response_type: 'code',
      client_id: client,
      redirect_uri: callback,
      ...(scope === undefined ? {} : { scope }),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource: RESOURCE,
    });
  const login = await post(s, '/login', { request: hidden(page.text, 'request'), passphrase });
  return { client, verifier, page, login };
}

/** The whole sign-in, approved with JLR: the last poll carries the redirect to the client. */
async function signIn(s: Setup) {
  const started = await start(s);
  const device = hidden(started.login.text, 'device');
  s.jlr.device = 'approved';
  const poll = await post(s, '/login/poll', { device });
  return { ...started, device, poll };
}

function exchange(s: Setup, client: string, verifier: string, redirect: string) {
  return post(s, '/token', {
    grant_type: 'authorization_code',
    client_id: client,
    code: new URL(redirect).searchParams.get('code'),
    code_verifier: verifier,
    redirect_uri: CLAUDE,
    resource: RESOURCE,
  });
}

async function tokens(s: Setup) {
  const { client, verifier, poll } = await signIn(s);
  const redirect = poll.body.redirect as string;
  const { status, body } = await exchange(s, client, verifier, redirect);
  expect(status).toBe(200);
  return {
    client,
    redirect,
    body,
    access: body.access_token as string,
    refresh: body.refresh_token as string,
  };
}

const refresh = (s: Setup, client: string, refreshToken: string) =>
  post(s, '/token', {
    grant_type: 'refresh_token',
    client_id: client,
    refresh_token: refreshToken,
  });

describe('/mcp', () => {
  it('accepts only POST, and only the configured hosts', async () => {
    const s = setup({ ALLOWED_HOSTS: 'mcp.example.com' });
    expect((await request(s.app).post('/mcp').send({})).status).toBe(403);
    const get = await request(s.app).get('/mcp').set('Host', 'mcp.example.com');
    expect(get.status).toBe(405);
  });

  it('answers a malformed body with a parse error', async () => {
    const s = setup();
    const { access } = await tokens(s);
    const res = await request(s.app)
      .post('/mcp')
      .set('Authorization', `Bearer ${access}`)
      .set('Content-Type', 'application/json')
      .send('{');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32700);
  });
});

describe('OAuth discovery and registration', () => {
  it('challenges /mcp with a Bearer pointer to the protected resource metadata', async () => {
    const s = setup();
    for (const authorization of [undefined, `Basic ${Buffer.from('a:b').toString('base64')}`]) {
      const call = request(s.app).post('/mcp');
      const res = await (authorization ? call.set('Authorization', authorization) : call);
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe(
        `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });

  it('serves RFC 8414 metadata with S256 PKCE and RFC 9207 iss', async () => {
    const s = setup();
    const res = await request(s.app).get('/.well-known/oauth-authorization-server');
    expect(res.body).toMatchObject({
      issuer: `${BASE}/`,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      authorization_response_iss_parameter_supported: true,
    });
    const resource = await request(s.app).get('/.well-known/oauth-protected-resource/mcp');
    expect(resource.body.resource).toBe(RESOURCE);
  });

  it("registers Claude's callback and loopback, refuses anything else", async () => {
    const s = setup();
    expect((await register(s, [CLAUDE, 'http://localhost:3118/callback'])).status).toBe(201);
    for (const uri of ['https://evil.example.com/callback', 'http://localhost.evil.com/cb']) {
      expect((await register(s, [uri])).status, uri).toBe(400);
    }
  });
});

describe('ChatGPT and Meta Muse', () => {
  const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const MUSE = 'https://muse.ai/api/hatch/oauth/callback';
  const MUSE_OLD = 'https://agent.meta.ai/api/hatch/oauth/callback';
  const OAUTH_REDIRECT_URIS = [CHATGPT, MUSE, MUSE_OLD].join(',');

  it('are refused until their callbacks are in OAUTH_REDIRECT_URIS, then only exactly', async () => {
    for (const uri of [CHATGPT, MUSE, MUSE_OLD]) {
      expect((await register(setup(), [uri])).status, uri).toBe(400);
      expect((await register(setup({ OAUTH_REDIRECT_URIS }), [uri])).status, uri).toBe(201);
      expect((await register(setup({ OAUTH_REDIRECT_URIS }), [`${uri}/x`])).status, uri).toBe(400);
    }
  });

  // Muse has been seen asking for offline_access, which this server has no scopes to match.
  it.each([
    ['ChatGPT', CHATGPT, undefined],
    ['Muse', MUSE, 'offline_access'],
    ['Muse at its older address', MUSE_OLD, 'offline_access'],
  ])('%s signs in, calls a tool and refreshes', async (_name, callback, scope) => {
    const s = setup({ OAUTH_REDIRECT_URIS });
    const { client, verifier, login } = await start(s, PASSPHRASE, callback, scope);
    // Browsers apply form-action to the redirect after the form is sent.
    expect(login.headers['content-security-policy']).toContain(new URL(callback).origin);
    s.jlr.device = 'approved';
    const poll = await post(s, '/login/poll', { device: hidden(login.text, 'device') });
    const redirect = new URL(poll.body.redirect as string);
    expect(redirect.origin + redirect.pathname).toBe(callback);
    // ChatGPT rejects the answer unless this matches the metadata's issuer exactly.
    expect(redirect.searchParams.get('iss')).toBe(`${BASE}/`);

    const token = await post(s, '/token', {
      grant_type: 'authorization_code',
      client_id: client,
      code: redirect.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: callback,
      resource: RESOURCE,
    });
    expect(token.status).toBe(200);
    expect((await mcp(s, token.body.access_token as string)).status).toBe(200);

    const next = await refresh(s, client, token.body.refresh_token as string);
    expect(next.status).toBe(200);
    expect((await mcp(s, next.body.access_token as string)).status).toBe(200);
  });

  it('sends iss on error redirects too, as ChatGPT requires', async () => {
    const s = setup({ OAUTH_REDIRECT_URIS });
    const client = (await register(s, [CHATGPT])).body.client_id as string;
    const res = await request(s.app)
      .get('/authorize')
      .query({ response_type: 'code', client_id: client, redirect_uri: CHATGPT, state: 'xyz' });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
  });
});

describe('Sign-in', () => {
  it('asks for the passphrase first, on a page that cannot be framed', async () => {
    const { page } = await start(setup());
    expect(page.status).toBe(200);
    expect(page.text).toContain('name="passphrase"');
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-frame-options']).toBe('DENY');
  });

  it('refuses a wrong passphrase without asking JLR, and rate limits', async () => {
    const s = setup();
    for (let i = 0; i < 3; i += 1) {
      const { login } = await start(s, 'wrong passphrase!!');
      expect(login.status).toBe(401);
      expect(login.text).toContain('passphrase isn');
    }
    expect((await start(s)).login.status).toBe(429);
    expect(s.jlr.deviceStarts).toBe(0);
  });

  it("shows JLR's code and link, and keeps the device code and verifier sealed", async () => {
    const { login } = await start(setup());
    expect(login.status).toBe(200);
    expect(login.text).toContain('ABCD-EFGH');
    expect(login.text).toContain(
      'href="https://auth.jlr-vcdp.com/realms/public/device?user_code=ABCD-EFGH"',
    );
    expect(login.headers['content-security-policy']).toMatch(/script-src 'nonce-[^']+'/);
    expect(login.text).not.toContain('device-code-1');
    expect(login.text).not.toContain('verifier-1');
  });

  it('says so when JLR cannot be reached', async () => {
    const s = setup();
    s.jlr.down = true;
    const { login } = await start(s);
    expect(login.status).toBe(502);
    expect(login.text).toContain('reach JLR');
  });

  it('waits while pending, honouring the interval, then redirects with code, state and iss', async () => {
    const s = setup();
    const device = hidden((await start(s)).login.text, 'device');
    expect((await post(s, '/login/poll', { device })).body).toEqual({
      status: 'pending',
      interval: 5,
    });

    // Too soon: no second call to JLR.
    s.jlr.device = 'approved';
    expect((await post(s, '/login/poll', { device })).body.status).toBe('pending');
    expect(s.jlr.devicePolls).toBe(1);

    s.clock.now += 5_000;
    const done = await post(s, '/login/poll', { device });
    expect(done.body.status).toBe('done');
    const location = new URL(done.body.redirect as string);
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
  });

  it("keeps the redirect short however long JLR's tokens are", async () => {
    const s = setup();
    const { poll } = await signIn(s);
    expect((poll.body.redirect as string).length).toBeLessThan(1000);
  });

  it('returns a long state unchanged, and refuses one too long to carry', async () => {
    const s = setup();
    const state = 'é"'.repeat(680);
    const { login } = await start(s, PASSPHRASE, CLAUDE, undefined, state);
    s.jlr.device = 'approved';
    const poll = await post(s, '/login/poll', { device: hidden(login.text, 'device') });
    expect(new URL(poll.body.redirect as string).searchParams.get('state')).toBe(state);

    const client = (await register(s)).body.client_id as string;
    const refused = await request(s.app)
      .get('/authorize')
      .query({
        response_type: 'code',
        client_id: client,
        redirect_uri: CLAUDE,
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
        state: 'x'.repeat(2049),
      });
    expect(refused.status).toBe(302);
    expect(refused.headers.location).toContain('error=invalid_request');
  });

  it('works without the script, through the "I\'ve approved it" button', async () => {
    const s = setup();
    const device = hidden((await start(s)).login.text, 'device');
    const early = await post(s, '/login/complete', { device });
    expect(early.status).toBe(200);
    expect(early.text).toContain('confirmed it yet');
    s.clock.now += 5_000;
    s.jlr.device = 'approved';
    const done = await post(s, '/login/complete', { device });
    expect(done.status).toBe(303);
    expect(done.headers.location).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
  });

  it('gives an approved sign-in again when the answer was lost, for one exchange only', async () => {
    const s = setup();
    const { client, verifier, device, poll } = await signIn(s);

    // Later than the lost code lasts, e.g. a phone app coming back from the background.
    s.clock.now += 120_000;
    const again = await post(s, '/login/poll', { device });
    expect(again.body.status).toBe('done');
    expect(s.jlr.devicePolls).toBe(1);
    expect((await exchange(s, client, verifier, poll.body.redirect as string)).status).toBe(400);
    const res = await exchange(s, client, verifier, again.body.redirect as string);
    expect(res.status).toBe(200);
    // Still counted from when JLR issued its token.
    expect(res.body.expires_in).toBe(300 - 60 - 120);

    // Another code for the same sign-in is no use once one has been exchanged.
    const button = await post(s, '/login/complete', { device });
    expect(button.status).toBe(303);
    const second = await exchange(s, client, verifier, button.headers.location as string);
    expect(second.status).toBe(400);
    expect(second.body.error).toBe('invalid_grant');
  });

  it('gives racing checks the same approved sign-in', async () => {
    const s = setup();
    const device = hidden((await start(s)).login.text, 'device');
    s.jlr.device = 'approved';
    s.jlr.delayMs = 50;
    const [poll, button] = await Promise.all([
      post(s, '/login/poll', { device }),
      post(s, '/login/complete', { device }),
    ]);
    expect(poll.body.status).toBe('done');
    expect(button.status).toBe(303);
    expect(s.jlr.devicePolls).toBe(1);
  });

  it('refuses a forged or expired device sign-in', async () => {
    const s = setup();
    expect((await post(s, '/login/poll', { device: 'abc' })).status).toBe(400);
    const device = hidden((await start(s)).login.text, 'device');
    s.clock.now += 901_000;
    expect((await post(s, '/login/poll', { device })).body.status).toBe('failed');
    expect(s.jlr.devicePolls).toBe(0);
  });
});

describe('The allowed VIN', () => {
  it.each(['ALLOWED_VIN', 'JLR_CLIENT_ID'])(
    'refuses everyone while %s is unset, without asking JLR',
    async (name) => {
      const working = setup();
      const { client, access, refresh: refreshToken } = await tokens(working);
      const unset = setup({ [name]: '' }, working.fake);
      const { login } = await start(unset);
      expect(login.status).toBe(503);
      expect(login.text).toContain('set up yet');
      expect(unset.jlr.deviceStarts).toBe(1);
      // A sign-in from before it was unset stops working too.
      expect((await mcp(unset, access)).status).toBe(403);
      expect((await refresh(unset, client, refreshToken)).body.error).toBe('invalid_grant');
      // Only someone with the passphrase is told why.
      expect((await start(unset, 'wrong passphrase!!')).login.status).toBe(401);
    },
  );

  it('refuses other vehicles, and tokens naming none, exactly like a declined sign-in', async () => {
    const declined = setup();
    const device = hidden((await start(declined)).login.text, 'device');
    declined.jlr.device = 'denied';
    const denied = await post(declined, '/login/poll', { device });
    expect(denied.status).toBe(403);

    for (const [vins, step] of [
      [[OTHER_VIN], 'vehicle'],
      [[], 'no_vehicles'],
    ] as const) {
      const s = setup();
      s.jlr.vins = [...vins];
      const { poll } = await signIn(s);
      expect(poll.status).toBe(403);
      expect(poll.body).toEqual(denied.body);
      expect(s.lines.join('\n')).toContain(`"step":"${step}"`);
    }
  });

  it('carries only the allowed vehicle when the account has several', async () => {
    const s = setup();
    s.jlr.vins = [OTHER_VIN, VIN];
    const { access } = await tokens(s);
    expect((await mcp(s, access)).body.result.structuredContent).toEqual({
      ours: true,
      accessToken: 'jlr-access-1',
      categories: ['status', 'position'],
      client: 'Claude',
    });
  });

  it('is checked again on every call and refresh, so changing it ends old sign-ins', async () => {
    const s = setup();
    const { client, access, refresh: refreshToken } = await tokens(s);
    const changed = setup({ ALLOWED_VIN: OTHER_VIN }, s.fake);
    expect((await mcp(changed, access)).status).toBe(403);
    expect((await refresh(changed, client, refreshToken)).body.error).toBe('invalid_grant');
    expect(s.jlr.refreshes).toBe(0);
  });

  it('ends the sign-in at refresh when JLR stops covering the vehicle', async () => {
    const s = setup();
    const { client, refresh: refreshToken } = await tokens(s);
    s.jlr.vins = [];
    expect((await refresh(s, client, refreshToken)).body.error).toBe('invalid_grant');
  });
});

describe('Tokens', () => {
  it("issues sealed tokens that expire before JLR's access token", async () => {
    const s = setup();
    const { body, access, refresh: refreshToken } = await tokens(s);
    expect(body.token_type).toBe('Bearer');
    expect(body.expires_in).toBe(300 - 60);
    expect(access).not.toContain('jlr-access');
    expect(refreshToken).not.toContain('jlr-refresh');
    // One kind can't stand in for the other.
    expect((await mcp(s, refreshToken)).status).toBe(401);

    s.clock.now += 241_000;
    const expired = await mcp(s, access);
    expect(expired.status).toBe(401);
    expect(expired.headers['www-authenticate']).toContain('invalid_token');
  });

  it("never outlives JLR's token, however late the sign-in is finished", async () => {
    const s = setup();
    const { client, verifier, device } = await signIn(s);
    s.clock.now += 290_000;
    const late = await post(s, '/login/poll', { device });
    const res = await exchange(s, client, verifier, late.body.redirect as string);
    expect(res.body.expires_in).toBe(10);
    s.clock.now += 10_000;
    expect((await mcp(s, res.body.access_token as string)).status).toBe(401);
    expect((await refresh(s, client, res.body.refresh_token as string)).status).toBe(200);
  });

  it('counts a repeated refresh from now, and keeps it usable after its token ends', async () => {
    const s = setup();
    const { client, refresh: refreshToken } = await tokens(s);
    expect((await refresh(s, client, refreshToken)).body.expires_in).toBe(240);
    s.clock.now += 100_000;
    expect((await refresh(s, client, refreshToken)).body.expires_in).toBe(140);
    s.clock.now += 170_000;
    const ended = await refresh(s, client, refreshToken);
    expect(ended.body.expires_in).toBe(1);
    expect(s.jlr.refreshes).toBe(1);
    expect((await refresh(s, client, ended.body.refresh_token as string)).status).toBe(200);
  });

  it('refuses a wrong PKCE verifier and another client', async () => {
    const s = setup();
    const { client, verifier, poll } = await signIn(s);
    const redirect = poll.body.redirect as string;
    const wrong = randomBytes(32).toString('base64url');
    expect((await exchange(s, client, wrong, redirect)).status).toBe(400);
    const other = (await register(s, ['http://localhost:1/cb'])).body.client_id as string;
    expect((await exchange(s, other, verifier, redirect)).status).toBe(400);
    // Neither attempt spent the code.
    expect((await exchange(s, client, verifier, redirect)).status).toBe(200);
  });

  it('does one JLR refresh per refresh, and passes the new pair on', async () => {
    const s = setup();
    const { client, refresh: refreshToken } = await tokens(s);
    const first = await refresh(s, client, refreshToken);
    const second = await refresh(s, client, first.body.refresh_token as string);
    expect(second.status).toBe(200);
    expect(s.jlr.refreshes).toBe(2);
    expect(
      (await mcp(s, second.body.access_token as string)).body.result.structuredContent.accessToken,
    ).toBe('jlr-access-3');
  });

  it('gives a repeated or racing refresh the same answer instead of spending the token twice', async () => {
    const s = setup();
    const { client, refresh: refreshToken } = await tokens(s);
    s.jlr.delayMs = 20;
    const [a, b] = await Promise.all([
      refresh(s, client, refreshToken),
      refresh(s, client, refreshToken),
    ]);
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(s.jlr.refreshes).toBe(1);

    // Later on, a replay reaches JLR, which has revoked it.
    s.clock.now += 6 * 60 * 1000;
    const replay = await refresh(s, client, refreshToken);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
  });

  it('says try again when JLR is down, without ending the sign-in', async () => {
    const s = setup();
    const { client, refresh: refreshToken } = await tokens(s);
    s.jlr.down = true;
    expect((await refresh(s, client, refreshToken)).status).toBe(500);
    s.jlr.down = false;
    expect((await refresh(s, client, refreshToken)).status).toBe(200);
  });

  it.each([
    { name: '14 days, as documented', jlr: 14 * 86_400, days: 14 },
    { name: 'no expiry, as measured', jlr: 0, days: 30 },
    { name: 'nothing said', jlr: undefined, days: 30 },
  ])("lets the refresh token last as long as JLR's: $name", async ({ jlr, days }) => {
    const s = setup();
    s.jlr.refreshExpiresIn = jlr;
    const { client, refresh: refreshToken } = await tokens(s);
    s.clock.now += (days * 86_400 + 1) * 1000;
    const late = await refresh(s, client, refreshToken);
    expect(late.body.error_description).toContain('expired');
    expect(s.jlr.refreshes).toBe(0);
  });

  it('never logs the VIN, tokens, codes or passphrase', async () => {
    const s = setup();
    const { client, redirect, access, refresh: refreshToken } = await tokens(s);
    await mcp(s, access);
    await refresh(s, client, refreshToken);
    const log = s.lines.join('\n');
    for (const secret of [
      VIN,
      PASSPHRASE,
      'jlr-access-',
      'jlr-refresh-',
      'device-code-',
      'verifier-',
      'ABCD-EFGH',
      new URL(redirect).searchParams.get('code') ?? 'no-code',
      access,
      refreshToken,
    ]) {
      expect(log).not.toContain(secret);
    }
    const events = s.lines.map((line) => (JSON.parse(line) as { event?: string }).event);
    expect(events.filter((event) => event !== undefined)).toEqual([
      'login_started',
      'login',
      'refresh',
    ]);
  });
});
