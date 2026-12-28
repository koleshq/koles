/**
 * The key pair a server signs its pushes with (VAPID, RFC 8292): P-256, kept as browsers and other tools write it — base64url
 * of the uncompressed point and of the private scalar. From KOLES_VAPID_PUBLIC_KEY / KOLES_VAPID_PRIVATE_KEY, else made on
 * first need and kept in `core.push_vapid`: browsers subscribe to one key, so it has to outlive a restart.
 */
import { createECDH, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { as, CORE_ROLE } from '../db.ts';
import type { Kernel } from '../kernel.ts';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

const CURVE = 'prime256v1';
const B64 = /^[A-Za-z0-9_-]+$/;
export const fromB64 = (s: string) => Buffer.from(s, 'base64url');

export function newVapidKeys(): VapidKeys {
  const pair = createECDH(CURVE);
  pair.generateKeys();
  // the scalar may come out shorter than 32 bytes: its leading zeros belong to it
  return { publicKey: pair.getPublicKey().toString('base64url'), privateKey: Buffer.concat([Buffer.alloc(32), pair.getPrivateKey()]).subarray(-32).toString('base64url') };
}

/** Throws unless both halves are there, well formed and of one pair. */
export function checkVapidKeys(k: VapidKeys): VapidKeys {
  const secret = B64.test(k.privateKey) ? fromB64(k.privateKey) : Buffer.alloc(0);
  if (secret.length !== 32) throw new Error('KOLES_VAPID_PRIVATE_KEY must be 32 bytes in base64url');
  const pair = createECDH(CURVE);
  try {
    pair.setPrivateKey(secret);
  } catch {
    throw new Error('KOLES_VAPID_PRIVATE_KEY is not a P-256 key');
  }
  if (pair.getPublicKey().toString('base64url') !== k.publicKey.replace(/=+$/, '')) throw new Error('KOLES_VAPID_PUBLIC_KEY does not belong to KOLES_VAPID_PRIVATE_KEY');
  return { publicKey: pair.getPublicKey().toString('base64url'), privateKey: k.privateKey };
}

/** KOLES_VAPID_*: null when neither is set; an error when one is missing or they do not match. */
export function vapidFromEnv(env: Record<string, string | undefined> = process.env): VapidKeys | null {
  const publicKey = env.KOLES_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.KOLES_VAPID_PRIVATE_KEY?.trim();
  if (!publicKey && !privateKey) return null;
  if (!publicKey || !privateKey) throw new Error('KOLES_VAPID_PUBLIC_KEY and KOLES_VAPID_PRIVATE_KEY go together');
  return checkVapidKeys({ publicKey, privateKey });
}

/** The pair of this installation, made by whichever process asks first. */
export function storedVapidKeys(k: Kernel): Promise<VapidKeys> {
  return k.db.systemTx(async (tx) => {
    await as(tx, CORE_ROLE);
    const read = async () => (await tx.query(`select public_key as "publicKey", private_key as "privateKey" from core.push_vapid`)).rows[0] as VapidKeys | undefined;
    const have = await read();
    if (have) return have;
    const made = newVapidKeys();
    await tx.query(`insert into core.push_vapid (public_key, private_key) values ($1, $2) on conflict (id) do nothing`, [made.publicKey, made.privateKey]);
    return (await read())!;
  });
}

const keyObject = (k: VapidKeys): KeyObject => {
  const point = fromB64(k.publicKey);
  return createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: k.privateKey, x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
};
const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** The Authorization header for one push service: a token for its origin alone, valid for 12 hours. */
export function vapidHeader(k: VapidKeys, endpoint: string, subject: string, now = Date.now()): string {
  const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  return `vapid t=${body}.${sign('sha256', Buffer.from(body), { key: keyObject(k), dsaEncoding: 'ieee-p1363' }).toString('base64url')}, k=${k.publicKey}`;
}
