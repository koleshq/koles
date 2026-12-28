/**
 * License keys for tests. The pair is made anew in every process and lives in memory only: no private key is ever written
 * to this repository, not even a test one.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { DAY_MS, LICENSE_ISSUER, LICENSE_TYPE, type LicenseClaims, type LicenseKeys, type LicenseOptions } from '../src/index.ts';

const publicOf = (k: KeyObject) => k.export({ format: 'jwk' }).x!;
const pair = generateKeyPairSync('ed25519');
export const KID = 'test';
export const TEST_KEYS: LicenseKeys = { [KID]: publicOf(pair.publicKey) };
/** Someone else's pair, unknown to every server. */
export const stranger = generateKeyPairSync('ed25519');

export const LICENSE_ID = '0194f0c2-7b1e-7c3a-9d55-2f6f0f8f4a11';
export const ISSUED = Date.parse('2027-01-15T10:00:00Z');
export const EXPIRES = Date.parse('2028-01-15T10:00:00Z');
export const GRACE_ENDS = EXPIRES + 14 * DAY_MS;

export const claimsOf = (over: Partial<LicenseClaims> = {}): LicenseClaims => ({
  v: 1,
  iss: LICENSE_ISSUER,
  licenseId: LICENSE_ID,
  org: 'Acme Ltd',
  tier: 'pro',
  seats: 50,
  features: ['probe'],
  issuedAt: new Date(ISSUED).toISOString(),
  expiresAt: new Date(EXPIRES).toISOString(),
  gracePeriod: 14,
  ...over,
});

const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** Any payload under any header, signed: also what the issuer would never sign. */
export function signed(payload: unknown, opts: { header?: Record<string, unknown>; key?: KeyObject } = {}): string {
  const text = `${part({ alg: 'EdDSA', typ: LICENSE_TYPE, kid: KID, ...opts.header })}.${part(payload)}`;
  return `${text}.${sign(null, Buffer.from(text), opts.key ?? pair.privateKey).toString('base64url')}`;
}
export const licenseKey = (over: Partial<LicenseClaims> = {}) => signed(claimsOf(over));

/** A server whose license ended long ago — every Community test must pass on it (KOLES_TEST_LICENSE=readonly). */
export const expiredLicense = (): LicenseOptions => ({
  publicKeys: TEST_KEYS,
  key: licenseKey({ features: ['audit', 'sso.oidc', 'sso.saml', 'hr'], issuedAt: '2020-01-01T00:00:00Z', expiresAt: '2021-01-01T00:00:00Z' }),
});
