import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { JlrSession } from '../../src/jlr/session.js';
import { VIN } from '../env.js';

const OTHER = 'SALTEST0000000001';

describe('JlrSession', () => {
  it('redacts itself however it is printed', () => {
    const session = new JlrSession('jlr-access', VIN, ['status']);
    for (const text of [JSON.stringify(session), String(session), inspect(session)]) {
      expect(text).toContain('REDACTED');
      expect(text).not.toContain(VIN);
      expect(text).not.toContain('jlr-access');
    }
  });

  it('keys accounts by car, without revealing it', () => {
    const key = new JlrSession('a', VIN, []).accountKey;
    expect(new JlrSession('b', VIN.toLowerCase(), []).accountKey).toBe(key);
    expect(new JlrSession('a', OTHER, []).accountKey).not.toBe(key);
    expect(key).not.toContain(VIN);
  });

  it('needs a token and a valid VIN', () => {
    expect(() => new JlrSession('', VIN, [])).toThrow();
    expect(() => new JlrSession('a', 'nope', [])).toThrow(/valid VIN/);
  });
});
