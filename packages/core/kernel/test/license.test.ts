/** The license key itself (ADR 0025): what is accepted, what is refused and why, and the state on every side of a date. */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DAY_MS, LICENSE_KEYS, LicenseError, licenseAllows, licenseState, verifyLicense } from '../src/index.ts';
import { claimsOf, EXPIRES, GRACE_ENDS, licenseKey, signed, stranger, TEST_KEYS } from './license-kit.ts';

const problem = (key: string, keys = TEST_KEYS) => {
  try {
    verifyLicense(key, keys);
    return null;
  } catch (e) {
    if (!(e instanceof LicenseError)) throw e;
    expect(e.message).not.toContain(key || 'no key');
    return e.problem;
  }
};
const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

describe('a license key', () => {
  it('signed by a known key: the claims, about 600 characters', () => {
    const key = licenseKey();
    expect(verifyLicense(key, TEST_KEYS)).toEqual(claimsOf());
    expect(key.length).toBeLessThan(700);
    expect(verifyLicense(licenseKey({ seats: null }), TEST_KEYS).seats).toBeNull();
  });

  it('unknown fields and features come with a newer issue: accepted, the fields dropped', () => {
    const c = verifyLicense(signed({ ...claimsOf({ features: ['probe', 'teleport'] }), region: 'eu' }), TEST_KEYS);
    expect(c).toEqual(claimsOf({ features: ['probe', 'teleport'] }));
  });

  it('any single character changed in any of the three parts: refused', () => {
    const key = licenseKey();
    for (let i = 0; i < key.length; i++) {
      const bad = `${key.slice(0, i)}${key[i] === 'A' ? 'B' : 'A'}${key.slice(i + 1)}`;
      expect(problem(bad), `character ${i}`).not.toBeNull();
    }
    // the last character of a signature holds four unused bits: another spelling of the same bytes is another key
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const c of alphabet) if (c !== key.at(-1)) expect(problem(key.slice(0, -1) + c)).not.toBeNull();
  });

  it('a payload swapped under a real signature: more people, more features, a later end', () => {
    const [h, , s] = licenseKey().split('.');
    for (const over of [{ seats: 5000 }, { features: ['probe', 'other'] }, { expiresAt: '2099-01-01T00:00:00Z' }]) expect(problem(`${h}.${b64(claimsOf(over))}.${s}`)).toBe('signature');
  });

  it('another algorithm, type or key id; a key carried in the header means nothing', () => {
    const body = b64(claimsOf());
    expect(problem(`${b64({ alg: 'none', typ: 'koles-license+jwt', kid: 'test' })}.${body}.AAAA`)).toBe('signature');
    expect(problem(`${b64({ alg: 'none', typ: 'koles-license+jwt', kid: 'test' })}.${body}.`)).toBe('malformed');
    // HS256 with the public key as the secret: the classic confusion
    const text = `${b64({ alg: 'HS256', typ: 'koles-license+jwt', kid: 'test' })}.${body}`;
    expect(problem(`${text}.${createHmac('sha256', TEST_KEYS.test!).update(text).digest('base64url')}`)).toBe('signature');
    expect(problem(signed(claimsOf(), { header: { typ: 'JWT' } }))).toBe('signature');
    for (const kid of ['2099-01', '__proto__', 'constructor', 'toString', '']) expect(problem(signed(claimsOf(), { header: { kid } }))).toBe('signature');
    const jwk = stranger.publicKey.export({ format: 'jwk' });
    expect(problem(signed(claimsOf(), { key: stranger.privateKey }))).toBe('signature');
    expect(problem(signed(claimsOf(), { key: stranger.privateKey, header: { jwk, jku: 'https://evil.example/keys', x5u: 'https://evil.example/cert' } }))).toBe('signature');
  });

  it('not a key at all, or too long: refused before anything is parsed', () => {
    for (const bad of ['', 'x', 'a.b', '..', 'a.b.c.d', '{}', 'polar_1234', '🔑.🔑.🔑', `${licenseKey()}=`]) expect(problem(bad), bad).toBe('malformed');
    expect(problem(signed({ ...claimsOf(), pad: 'x'.repeat(4096) }))).toBe('malformed');
  });

  it('signed by us but not a license: refused', () => {
    for (const bad of [null, [], 'text', {}, { ...claimsOf(), v: 2 }, { ...claimsOf(), iss: 'https://license.example.com' }, { ...claimsOf(), gracePeriod: 61 }, { ...claimsOf(), gracePeriod: -1 }, { ...claimsOf(), seats: 0 }, { ...claimsOf(), expiresAt: 'soon' }, { ...claimsOf(), features: 'all' }])
      expect(problem(signed(bad)), JSON.stringify(bad)).toBe('malformed');
  });

  it('this build trusts exactly the keys in its source, and each of them is a real Ed25519 key', () => {
    expect(problem(licenseKey(), LICENSE_KEYS)).toBe('signature');
    for (const x of Object.values(LICENSE_KEYS)) expect(Buffer.from(x, 'base64url')).toHaveLength(32);
  });
});

describe('the state', () => {
  it('to the millisecond: active, then the grace, then read-only', () => {
    const c = claimsOf();
    expect(licenseState(null, EXPIRES)).toBe('community');
    expect([EXPIRES - 1, EXPIRES, GRACE_ENDS - 1, GRACE_ENDS, GRACE_ENDS + 3650 * DAY_MS].map((t) => licenseState(c, t))).toEqual(['active', 'grace', 'grace', 'readonly', 'readonly']);
    expect(licenseState(claimsOf({ gracePeriod: 0 }), EXPIRES)).toBe('readonly');
  });

  it('a feature writes while it is named in a license that is active or in its grace', () => {
    const c = claimsOf({ tier: 'enterprise', features: ['audit'] });
    expect([EXPIRES - 1, GRACE_ENDS - 1, GRACE_ENDS].map((t) => licenseAllows(c, 'audit', t))).toEqual([true, true, false]);
    expect(licenseAllows(c, 'other', EXPIRES - 1)).toBe(false);
    expect(licenseAllows(null, 'audit', 0)).toBe(false);
  });
});
