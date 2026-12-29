/**
 * The license key of Self-Hosted Pro (ADR 0025): a document signed with Ed25519, checked here with a public key and no
 * request to anyone. Pure functions: a key and a clock in, claims and a state out. Where the key is kept — license-store.ts.
 *
 *   base64url(header) . base64url(payload) . base64url(signature)      JWS Compact, EdDSA
 *
 * Community needs no key and never asks this file anything: only a module that declares `license` in its manifest does.
 * The dates are `expiresAt` + `gracePeriod`, not the standard `exp`: a JWT library would refuse the key during its grace.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export const LICENSE_ISSUER = 'https://license.koles.app';
export const LICENSE_TYPE = 'koles-license+jwt';
/** A longer key is refused before it is looked at. */
export const LICENSE_MAX_BYTES = 4096;
export const DAY_MS = 86_400_000;

/** `kid` → an Ed25519 public key: its 32 bytes in base64url, the `x` of a JWK. */
export type LicenseKeys = Readonly<Record<string, string>>;

/**
 * The keys this build trusts: the working one and the reserve one. Empty until the owner makes the two pairs (the private
 * halves never come near a repository) — then no key is accepted and every server is Community. There is no environment
 * variable for this list on purpose; tests pass their own through `KernelOptions.license.publicKeys`.
 */
export const LICENSE_KEYS: LicenseKeys = {};

/** Why a key is not accepted: not a key of ours or damaged; signed by someone else or changed; over, with its grace. */
export type LicenseProblem = 'malformed' | 'signature' | 'expired';

export const LICENSE_PROBLEMS: Readonly<Record<LicenseProblem, string>> = {
  malformed: 'This is not a complete license key. Copy it again, from the first character to the last.',
  signature: 'This key is not signed by Koles, or it was changed. Copy it again, or update the server if the key is new.',
  expired: 'This license has expired. Enter a renewed key.',
};

export class LicenseError extends Error {
  override name = 'LicenseError';
  readonly problem: LicenseProblem;
  constructor(problem: LicenseProblem) {
    super(LICENSE_PROBLEMS[problem]);
    this.problem = problem;
  }
}

const Header = z.object({ alg: z.literal('EdDSA'), typ: z.literal(LICENSE_TYPE), kid: z.string().min(1).max(64) });

/** Unknown fields and features are dropped, not refused: an older server takes a key of a newer issue. */
const Claims = z
  .object({
    v: z.literal(1),
    iss: z.literal(LICENSE_ISSUER),
    /** The same through every renewal. */
    licenseId: z.uuid(),
    org: z.string().min(1).max(200),
    /** To be shown, never to be checked: rights come from `features` alone. */
    tier: z.string().min(1).max(40),
    /** People the package is meant for; null — no ceiling. Going over is shown and stops nobody. */
    seats: z.number().int().positive().nullable(),
    features: z.array(z.string().max(64)).max(100),
    issuedAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
    /** Days after `expiresAt` in which everything still works. */
    gracePeriod: z.number().int().min(0).max(60),
  });
export type LicenseClaims = z.infer<typeof Claims>;

/** Strict: one text for one sequence of bytes, so a changed character is never decoded to the same signature. */
function decode(part: string): Buffer | null {
  const bytes = Buffer.from(part, 'base64url');
  return part && bytes.toString('base64url') === part ? bytes : null;
}

function parsed<T>(schema: z.ZodType<T>, bytes: Buffer): T | null {
  try {
    const r = schema.safeParse(JSON.parse(bytes.toString('utf8')));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const imported = new Map<string, KeyObject>();
function publicKey(x: string): KeyObject {
  let key = imported.get(x);
  if (!key) {
    key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
    imported.set(x, key);
  }
  return key;
}

/** A key as people paste it: a letter may have broken it into lines. */
export const cleanLicenseKey = (key: string) => key.replace(/\s+/g, '');

/**
 * The claims of a key signed by one of `keys`; anything else throws a `LicenseError`. The signature is checked before the
 * payload is read. Says nothing about dates: `licenseState` does, at every use.
 */
export function verifyLicense(key: string, keys: LicenseKeys): LicenseClaims {
  if (Buffer.byteLength(key) > LICENSE_MAX_BYTES) throw new LicenseError('malformed');
  const parts = key.split('.');
  if (parts.length !== 3) throw new LicenseError('malformed');
  const [head, body, signature] = parts.map(decode);
  if (!head || !body || !signature) throw new LicenseError('malformed');
  // only these three fields are read: a key or an address of one inside the header (`jwk`, `jku`, `x5u`) means nothing
  const header = parsed(Header, head);
  if (!header || !Object.hasOwn(keys, header.kid)) throw new LicenseError('signature');
  if (signature.length !== 64 || !verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey(keys[header.kid]!), signature)) throw new LicenseError('signature');
  const claims = parsed(Claims, body);
  if (!claims) throw new LicenseError('malformed');
  return claims;
}

/** What the audit keeps of a key that has been verified: never the key. */
export function licenseSummary(key: string): Pick<LicenseClaims, 'licenseId' | 'tier' | 'expiresAt'> | null {
  const body = decode(key.split('.')[1] ?? '');
  const c = body && parsed(Claims, body);
  return c ? { licenseId: c.licenseId, tier: c.tier, expiresAt: c.expiresAt } : null;
}

/**
 *   community  no key, or not a valid one
 *   active     before `expiresAt`
 *   grace      then `gracePeriod` days: everything works, the server's administrator is told
 *   readonly   after that: Pro data is read and exported, not written
 */
export type LicenseState = 'community' | 'active' | 'grace' | 'readonly';

export const graceEnd = (c: Pick<LicenseClaims, 'expiresAt' | 'gracePeriod'>) => Date.parse(c.expiresAt) + c.gracePeriod * DAY_MS;

export function licenseState(claims: LicenseClaims | null, now: number): LicenseState {
  if (!claims) return 'community';
  if (now < Date.parse(claims.expiresAt)) return 'active';
  return now < graceEnd(claims) ? 'grace' : 'readonly';
}

/** Whether a paid feature may write: a license that is active or in its grace names it. */
export function licenseAllows(claims: LicenseClaims | null, feature: string, now: number): boolean {
  const state = licenseState(claims, now);
  return (state === 'active' || state === 'grace') && claims!.features.includes(feature);
}
