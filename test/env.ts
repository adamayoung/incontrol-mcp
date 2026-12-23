import { generateKeyPairSync } from 'node:crypto';

/** Made up: not a real car's VIN. */
export const VIN = 'SALTEST0000000000';
export const CLIENT_ID = 'dsas-000000000000';

/** A throwaway RSA key as JLR_CLIENT_KEY and JLR_DPOP_KEY expect it. */
export function privateKeySetting(modulusLength = 2048): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength });
  return privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
}

/** A complete environment for `loadConfig`. */
export const ENV = {
  PUBLIC_URL: 'https://mcp.example.com',
  OAUTH_TOKEN_KEY: Buffer.alloc(32, 7).toString('base64'),
  SIGNIN_PASSPHRASE: 'correct horse battery staple',
  ALLOWED_VIN: VIN,
  JLR_CLIENT_ID: CLIENT_ID,
  JLR_CLIENT_KEY: privateKeySetting(),
  JLR_DPOP_KEY: privateKeySetting(),
};
