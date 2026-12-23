import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { CLIENT_ID, ENV, privateKeySetting, VIN } from './env.js';

describe('loadConfig', () => {
  it('uses container-friendly defaults', () => {
    const config = loadConfig(ENV);
    expect(config).toMatchObject({
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      allowedHosts: [],
      allowedVin: VIN,
      authFailureLimit: 10,
      authFailureWindowMs: 900_000,
      callLimits: { perMinute: 60, perHour: 600 },
      trustProxy: 'loopback',
    });
    expect(config.oauth.publicUrl.href).toBe('https://mcp.example.com/');
    expect(config.oauth.redirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
    expect(config.jlr.clientId).toBe(CLIENT_ID);
    expect(config.jlr.clientKey.asymmetricKeyType).toBe('rsa');
    expect(config.jlr.dpopKey.asymmetricKeyType).toBe('rsa');
  });

  it.each(['PUBLIC_URL', 'OAUTH_TOKEN_KEY', 'SIGNIN_PASSPHRASE', 'JLR_CLIENT_KEY', 'JLR_DPOP_KEY'])(
    'requires %s',
    (name) => {
      expect(() => loadConfig({ ...ENV, [name]: '' })).toThrow(name);
    },
  );

  it('starts without the settings that come from data.jlr.com', () => {
    const config = loadConfig({ ...ENV, ALLOWED_VIN: '', JLR_CLIENT_ID: '' });
    expect(config.allowedVin).toBeUndefined();
    expect(config.jlr.clientId).toBeUndefined();
  });

  it('parses lists and treats empty values as unset', () => {
    const config = loadConfig({
      ...ENV,
      PORT: '',
      ALLOWED_HOSTS: 'mcp.example.com, localhost',
      ALLOWED_VIN: ` ${VIN.toLowerCase()} `,
    });
    expect(config.port).toBe(3000);
    expect(config.allowedHosts).toEqual(['mcp.example.com', 'localhost']);
    expect(config.allowedVin).toBe(VIN);
  });

  it('refuses a malformed VIN without repeating it', () => {
    const bad = 'SALTESTO000000000'; // the letter O isn't allowed in a VIN
    expect(() => loadConfig({ ...ENV, ALLOWED_VIN: bad })).toThrow(
      /ALLOWED_VIN must be a 17-character VIN$/,
    );
  });

  it('refuses private keys JLR would not accept', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    expect(() => loadConfig({ ...ENV, JLR_CLIENT_KEY: ec })).toThrow(/RSA key/);
    expect(() => loadConfig({ ...ENV, JLR_CLIENT_KEY: privateKeySetting(1024) })).toThrow(/2048/);
    expect(() => loadConfig({ ...ENV, JLR_DPOP_KEY: 'not-a-key' })).toThrow(/PKCS#8 DER$/);
  });

  it.each([
    'OAUTH_TOKEN_KEY',
    'SIGNIN_PASSPHRASE',
    'ALLOWED_VIN',
    'JLR_CLIENT_KEY',
    'JLR_DPOP_KEY',
  ])('explains an unresolved Key Vault reference in %s', (name) => {
    const reference = '@Microsoft.KeyVault(SecretUri=https://vault.example/secrets/x)';
    expect(() => loadConfig({ ...ENV, [name]: reference })).toThrow(
      `${name} is an unresolved Key Vault reference`,
    );
  });

  it('requires https except on localhost', () => {
    expect(() => loadConfig({ ...ENV, PUBLIC_URL: 'http://mcp.example.com' })).toThrow(/https/);
    expect(() => loadConfig({ ...ENV, PUBLIC_URL: 'http://localhost:3000' })).not.toThrow();
    expect(() => loadConfig({ ...ENV, PUBLIC_URL: 'https://mcp.example.com/mcp' })).toThrow(
      /origin/,
    );
  });
});
