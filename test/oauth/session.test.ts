import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { VehicleSession } from '../../src/auth/session.js';
import { VIN } from './fakeJlrAuth.js';

describe('VehicleSession', () => {
  it('never shows the VIN or token when turned into text', () => {
    const session = new VehicleSession(VIN, 'jlr-access-1');
    for (const text of [JSON.stringify({ session }), inspect(session), String(session)]) {
      expect(text).not.toContain(VIN);
      expect(text).not.toContain('jlr-access-1');
    }
    expect(session.accountKey).not.toContain(VIN);
  });
});
