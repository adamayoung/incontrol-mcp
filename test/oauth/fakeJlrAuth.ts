import type { DevicePoll, JlrAuthClient, JlrTokens } from '../../src/jlr/auth.js';
import { JlrError } from '../../src/jlr/errors.js';

/** Made-up VINs. Never put a real one in this repository. */
export const VIN = 'SALTESTVEHICLE001';
export const OTHER_VIN = 'SALTESTVEHICLE002';

/** JLR's sign-in server as the OAuth code sees it: an in-memory `JlrAuthClient`. */
export function fakeJlrAuth() {
  const state = {
    /** What the next device token poll answers. */
    device: 'pending' as 'pending' | 'slow_down' | 'approved' | 'denied' | 'expired',
    vehicles: [VIN] as string[],
    deviceStarts: 0,
    devicePolls: 0,
    refreshes: 0,
    issued: 0,
    /** Refresh tokens JLR still accepts. */
    validRefreshTokens: new Set<string>(),
    expiresIn: 300,
    refreshExpiresIn: undefined as number | undefined,
    /** Fail every call, as when JLR can't be reached. */
    down: false,
    /** Delay (ms) before answering, to test concurrency. */
    delayMs: 0,
  };

  const arrive = async () => {
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.down) throw new JlrError('upstream', 'Could not reach JLR');
  };

  const issueTokens = (): JlrTokens => {
    state.issued += 1;
    const refreshToken = `jlr-refresh-${state.issued}`;
    state.validRefreshTokens.add(refreshToken);
    return {
      accessToken: `jlr-access-${state.issued}`,
      refreshToken,
      expiresInSeconds: state.expiresIn,
      refreshExpiresInSeconds: state.refreshExpiresIn,
      vehicles: [...state.vehicles],
    };
  };

  const client = {
    async startDeviceAuthorization() {
      await arrive();
      state.deviceStarts += 1;
      return {
        deviceCode: `device-code-${state.deviceStarts}`,
        codeVerifier: `verifier-${state.deviceStarts}`,
        userCode: 'ABCD-EFGH',
        verificationUrl: 'https://auth.jlr-vcdp.com/realms/public/device?user_code=ABCD-EFGH',
        expiresInSeconds: 900,
        intervalSeconds: 5,
      };
    },
    async pollDeviceToken(deviceCode: string, codeVerifier: string): Promise<DevicePoll> {
      await arrive();
      state.devicePolls += 1;
      if (codeVerifier !== deviceCode.replace('device-code', 'verifier')) {
        throw new Error('the PKCE verifier does not belong to this device code');
      }
      if (state.device !== 'approved') return { status: state.device };
      state.device = 'expired'; // a device code is good for one exchange
      return { status: 'ok', tokens: issueTokens() };
    },
    async refresh(refreshToken: string) {
      await arrive();
      state.refreshes += 1;
      if (!state.validRefreshTokens.delete(refreshToken)) {
        throw new JlrError('auth', 'JLR no longer accepts this sign-in');
      }
      return issueTokens();
    },
  } satisfies Pick<JlrAuthClient, 'startDeviceAuthorization' | 'pollDeviceToken' | 'refresh'>;

  return { client: client, state };
}
