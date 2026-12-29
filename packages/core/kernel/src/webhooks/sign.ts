/**
 * Signature of an outgoing webhook, by the Standard Webhooks scheme (ADR 0027), so a receiver can check it with a ready library:
 *
 *   webhook-id         the delivery: the same for every attempt, for telling a repeat
 *   webhook-timestamp  seconds since 1970, when this attempt was made
 *   webhook-signature  `v1,` + base64(HMAC-SHA256(secret, `<id>.<timestamp>.<body>`)); several are separated by a space
 *
 * The secret is `whsec_` + base64 of 32 random bytes; the key is those bytes, not the text.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const PREFIX = 'whsec_';
/** A receiver refuses a timestamp further away than this. */
export const TOLERANCE_S = 300;

export const newWebhookSecret = () => PREFIX + randomBytes(32).toString('base64');

const keyOf = (secret: string) => Buffer.from(secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret, 'base64');

const mac = (secret: string, id: string, timestamp: number, body: string) => createHmac('sha256', keyOf(secret)).update(`${id}.${timestamp}.${body}`).digest();

export function signatureHeaders(secret: string, id: string, body: string, now = new Date()): Record<string, string> {
  const timestamp = Math.floor(now.getTime() / 1000);
  return { 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${mac(secret, id, timestamp, body).toString('base64')}` };
}

/** What a receiver does; the documentation shows the same steps. */
export function verifyWebhook(secret: string, headers: Record<string, string | undefined>, body: string, now = new Date()): boolean {
  const id = headers['webhook-id'];
  const timestamp = Number(headers['webhook-timestamp']);
  if (!id || !Number.isInteger(timestamp) || Math.abs(now.getTime() / 1000 - timestamp) > TOLERANCE_S) return false;
  const want = mac(secret, id, timestamp, body);
  return (headers['webhook-signature'] ?? '').split(' ').some((s) => {
    const [version, value] = s.split(',');
    const got = Buffer.from(value ?? '', 'base64');
    return version === 'v1' && got.length === want.length && timingSafeEqual(got, want);
  });
}
