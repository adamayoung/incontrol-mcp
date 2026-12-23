import { constants, createPublicKey, type KeyObject, sign } from 'node:crypto';

/** A compact JWT signed with PS256, the only algorithm JLR accepts. */
export function signJwt(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  key: KeyObject,
): string {
  const input = `${encode({ alg: 'PS256', ...header })}.${encode(claims)}`;
  const signature = sign('sha256', Buffer.from(input), {
    key,
    padding: constants.RSA_PKCS1_PSS_PADDING,
    saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
  });
  return `${input}.${signature.toString('base64url')}`;
}

/** The public half of an RSA private key, for a DPoP proof's `jwk` header. */
export function publicJwk(key: KeyObject): { kty: string; n: string; e: string } {
  const { kty, n, e } = createPublicKey(key).export({ format: 'jwk' });
  if (kty !== 'RSA' || n === undefined || e === undefined) throw new Error('Not an RSA key');
  return { kty, n, e };
}

/**
 * A JWT's claims, unverified, or an empty object if it isn't one. Only for reading what a token we
 * got straight from JLR says about itself.
 */
export function readClaims(token: string): Record<string, unknown> {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    return typeof claims === 'object' && claims !== null ? { ...claims } : {};
  } catch {
    return {};
  }
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
