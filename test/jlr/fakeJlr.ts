import { constants, createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';
import { DATA_URL } from '../../src/jlr/api.js';
import { DEVICE_URL, TOKEN_URL } from '../../src/jlr/auth.js';
import { CLIENT_ID, VIN } from '../env.js';

/** A JWT's parts, once its PS256 signature checks out. */
function open(token: string, key: KeyObject) {
  const [header = '', claims = '', signature = ''] = token.split('.');
  const valid = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    Buffer.from(signature, 'base64url'),
  );
  if (!valid) throw new Error('bad signature');
  return { header: decode(header), claims: decode(claims) };
}

const decode = (part: string) =>
  JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>;

/**
 * A fake JLR sign-in server and Data Hub behind `fetch`. It checks what the real ones check: client
 * assertions, PKCE, and DPoP proofs that are signed, single-use and tied to the token and URL.
 */
export function fakeJlr(options: { clientKey: KeyObject; now: () => number }) {
  const clientKey = createPublicKey(options.clientKey);
  const state = {
    device: 'pending' as string,
    /** Claims in the next access tokens. */
    claims: { vehicles: [VIN], categories: ['status', 'position'] } as Record<string, unknown>,
    /** Merged over the next token answers; `undefined` removes a field. */
    tokenFields: {} as Record<string, unknown>,
    /** Set to require this DPoP nonce. */
    nonce: undefined as string | undefined,
    /** Answer everything with this instead. */
    override: undefined as (() => Response) | undefined,
    /** Data answers by path under the car, e.g. `/status`. */
    data: new Map<string, unknown>(),
    /** Every request received, query included, with the VIN replaced. */
    requests: [] as string[],
  };
  const used = new Set<unknown>();
  let challenge: string | null = null;
  let refreshToken = '';
  let accessToken = '';
  let boundKey: string | undefined;
  let issued = 0;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  const once = (jti: unknown) => {
    if (typeof jti !== 'string' || used.has(jti)) throw new Error('jti reused');
    used.add(jti);
  };

  /** The proof's key, or a nonce challenge. Throws on anything malformed. */
  const checkProof = (url: URL, method: string, headers: Headers, token?: string) => {
    const proof = headers.get('DPoP') ?? '';
    const jwk = decode(proof.split('.')[0] ?? '').jwk as Record<string, string>;
    const { header, claims } = open(proof, createPublicKey({ key: jwk, format: 'jwk' }));
    if (header.alg !== 'PS256' || header.typ !== 'dpop+jwt') throw new Error('bad proof header');
    if (Object.keys(jwk).sort().join() !== 'e,kty,n') throw new Error('jwk must be public only');
    once(claims.jti);
    if (claims.htm !== method || claims.htu !== url.origin + url.pathname) throw new Error('htu');
    if (Math.abs(Number(claims.iat) * 1000 - options.now()) > 60_000) throw new Error('iat');
    const ath = token && createHash('sha256').update(token).digest('base64url');
    if (claims.ath !== ath) throw new Error('ath');
    return { key: JSON.stringify(jwk), nonceOk: claims.nonce === state.nonce };
  };

  const issue = () => {
    issued += 1;
    const claims = Buffer.from(JSON.stringify({ ...state.claims, n: issued })).toString(
      'base64url',
    );
    accessToken = `e30.${claims}.sig`;
    refreshToken = `jlr-refresh-${issued}`;
    return json(200, {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: 300,
      refresh_expires_in: 0,
      token_type: 'DPoP',
      ...state.tokenFields,
    });
  };

  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    state.requests.push(`${method} ${url.pathname}${url.search}`.replace(VIN, '{vin}'));
    if (state.override !== undefined) return Promise.resolve(state.override());
    return Promise.resolve(answer(url, method, headers, init?.body));
  };

  function answer(url: URL, method: string, headers: Headers, body: unknown): Response {
    if (url.href === DEVICE_URL || url.href === TOKEN_URL) {
      const form = new URLSearchParams(typeof body === 'string' ? body : '');
      const { claims } = open(form.get('client_assertion') ?? '', clientKey);
      once(claims.jti);
      if (claims.iss !== CLIENT_ID || claims.sub !== CLIENT_ID || claims.aud !== TOKEN_URL) {
        return json(401, { error: 'invalid_client' });
      }
      if (url.href === DEVICE_URL) {
        challenge = form.get('code_challenge');
        return json(200, {
          device_code: 'device-code',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://auth.jlr-vcdp.com/device',
          verification_uri_complete: 'https://auth.jlr-vcdp.com/device?user_code=ABCD-EFGH',
          expires_in: 900,
          interval: 5,
        });
      }
      const proof = checkProof(url, method, headers);
      if (state.nonce !== undefined && !proof.nonceOk) {
        return json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': state.nonce });
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (form.get('refresh_token') !== refreshToken)
          return json(400, { error: 'invalid_grant' });
      } else {
        const verifier = createHash('sha256').update(form.get('code_verifier') ?? '');
        if (verifier.digest('base64url') !== challenge) return json(400, { error: 'bad_verifier' });
        if (state.device !== 'approved') return json(400, { error: state.device });
      }
      boundKey = proof.key;
      return issue();
    }

    const prefix = `/v1/vehicles/${VIN}`;
    if (url.origin !== DATA_URL || !url.pathname.startsWith(prefix) || method !== 'GET') {
      return json(404, {});
    }
    const token = headers.get('Authorization')?.replace(/^DPoP /, '') ?? '';
    const proof = checkProof(url, method, headers, token);
    if (token !== accessToken || proof.key !== boundKey) return json(401, {});
    if (state.nonce !== undefined && !proof.nonceOk) {
      return json(
        401,
        {},
        { 'DPoP-Nonce': state.nonce, 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"' },
      );
    }
    const data = state.data.get(url.pathname.slice(prefix.length));
    if (data instanceof Response) return data.clone();
    return data === undefined ? json(404, {}) : json(200, data);
  }

  return { fetch, state, json };
}
