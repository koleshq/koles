/**
 * A push message only its browser can read (RFC 8291 over RFC 8188 `aes128gcm`): the push service that carries it sees its
 * size and nothing else. `node:crypto` alone.
 */
import { createCipheriv, createECDH, ECDH, hkdfSync, randomBytes } from 'node:crypto';

export interface BrowserKeys {
  /** The browser's P-256 point (65 bytes) and its secret (16 bytes), base64url. */
  p256dh: string;
  auth: string;
}

const CURVE = 'prime256v1';
const RECORD = 4096;
/** What fits in one record: its tag and the end mark take 17 bytes. Push services refuse more than 4096 in all. */
export const PUSH_MAX_BYTES = 3993;
const hkdf = (salt: Buffer, key: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync('sha256', key, salt, info, length));

/** Whether these can encrypt at all: the lengths, and a point that is on the curve. */
export function areBrowserKeys(k: BrowserKeys): boolean {
  if (![k.p256dh, k.auth].every((v) => /^[A-Za-z0-9_-]+={0,2}$/.test(v))) return false;
  const point = Buffer.from(k.p256dh, 'base64url');
  if (point.length !== 65 || point[0] !== 4 || Buffer.from(k.auth, 'base64url').length !== 16) return false;
  try {
    ECDH.convertKey(point, CURVE, undefined, undefined, 'compressed');
    return true;
  } catch {
    return false;
  }
}

/** The body of the request. `fixed` — the salt and the one-time private key of the RFC's example, for the test alone. */
export function encryptPush(text: string, to: BrowserKeys, fixed?: { salt: Buffer; privateKey: Buffer }): Buffer {
  const plain = Buffer.from(text);
  if (plain.length > PUSH_MAX_BYTES) throw new Error(`a push message is at most ${PUSH_MAX_BYTES} bytes`);
  const browser = Buffer.from(to.p256dh, 'base64url');
  const once = createECDH(CURVE);
  if (fixed) once.setPrivateKey(fixed.privateKey);
  else once.generateKeys();
  const own = once.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(16);
  const ikm = hkdf(Buffer.from(to.auth, 'base64url'), once.computeSecret(browser), Buffer.concat([Buffer.from('WebPush: info\0'), browser, own]), 32);
  const key = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(RECORD, 0);
  head.writeUInt8(own.length, 4);
  return Buffer.concat([salt, head, own, cipher.update(Buffer.concat([plain, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}
