import { JlrError } from '../../src/jlr/errors.js';
import type { JlrAuth, JlrTokens } from '../../src/jlr/types.js';
import { VIN } from '../env.js';

/** Made up, like VIN. */
export const OTHER_VIN = 'SALTEST0000000001';

/** JLR's sign-in server as the OAuth code sees it: an in-memory `JlrAuth`. */
export function fakeJlrAuth() {
  const state = {
    /** What the next device token poll answers. */
    device: 'pending' as 'pending' | 'slow_down' | 'approved' | 'denied' | 'expired',
    vins: [VIN] as string[],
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
      ...(state.refreshExpiresIn === undefined
        ? {}
        : { refreshExpiresInSeconds: state.refreshExpiresIn }),
      vins: [...state.vins],
      categories: ['status', 'position'],
    };
  };

  const auth: JlrAuth = {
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
    async pollDeviceToken({ deviceCode, codeVerifier }) {
      await arrive();
      state.devicePolls += 1;
      if (codeVerifier !== deviceCode.replace('device-code', 'verifier')) {
        throw new Error('the PKCE verifier does not belong to this device code');
      }
      if (state.device !== 'approved') return { status: state.device };
      state.device = 'expired'; // a device code is good for one exchange
      return { status: 'ok', tokens: issueTokens() };
    },
    async refresh(refreshToken) {
      await arrive();
      state.refreshes += 1;
      if (!state.validRefreshTokens.delete(refreshToken)) {
        throw new JlrError('auth', 'JLR no longer accepts this sign-in');
      }
      return issueTokens();
    },
  };

  return { auth, state };
}
