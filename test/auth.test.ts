import { describe, expect, it } from 'vitest';
import { networkOf, stripPort } from '../src/auth/middleware.js';

describe('rate limit keys', () => {
  it('puts a whole IPv6 /64 in one bucket', () => {
    const key = networkOf('2001:db8:1:2::1');
    expect(key).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:DB8:1:2:ffff:1:2:3')).toBe(key);
    expect(networkOf(stripPort('[2001:db8:1:2::9]:4711'))).toBe(key);
    expect(networkOf('2001:db8:1:3::1')).not.toBe(key);
    expect(networkOf('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(networkOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(networkOf('::1')).toBe('0:0:0:0::/64');
  });

  it('keeps IPv4 addresses whole, however they are written', () => {
    expect(networkOf('192.0.2.7')).toBe('192.0.2.7');
    expect(networkOf('::ffff:192.0.2.7')).toBe('192.0.2.7');
    expect(networkOf('::ffff:c000:207')).toBe('192.0.2.7');
    expect(networkOf('unknown')).toBe('unknown');
  });
});
