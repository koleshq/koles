/**
 * Links that carry a file's bytes past the model's context (ADR 0023): `/v1/files/ticket/<payload>.<signature>`, 5 minutes.
 * A link says who may do what; whether they still may — the token, the membership, the file — is checked again when used.
 */
import { createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const TICKET_TTL_MS = 5 * 60_000;
const Who = { tenantId: z.uuid(), actorId: z.uuid(), tokenId: z.uuid(), exp: z.number() };
const Ticket = z.discriminatedUnion('op', [
  z.object({ op: z.literal('get'), ...Who, file: z.uuid() }),
  /** `once` — the idempotency key of the upload: a second PUT returns the first file. */
  z.object({ op: z.literal('put'), ...Who, parent: z.uuid(), name: z.string(), mime: z.string(), size: z.number(), once: z.uuid() }),
]);
export type Ticket = z.infer<typeof Ticket>;
type Unsigned<T> = T extends unknown ? Omit<T, 'exp' | 'once'> : never;

/** The signing key of an installation, from its session secret; without one — a key of this process's life. */
export const ticketKeyFrom = (secret: string | undefined): Buffer => (secret ? Buffer.from(hkdfSync('sha256', secret, '', 'koles file tickets', 32)) : randomBytes(32));

export class Tickets {
  private readonly key: Buffer;
  private readonly now: () => number;
  constructor(key: Buffer, now: () => number = Date.now) {
    this.key = key;
    this.now = now;
  }

  private sign(payload: string) {
    return createHmac('sha256', this.key).update(payload).digest();
  }

  issue(t: Unsigned<Ticket>): string {
    const full = { ...t, exp: this.now() + TICKET_TTL_MS, ...(t.op === 'put' && { once: randomUUID() }) };
    const payload = Buffer.from(JSON.stringify(full)).toString('base64url');
    return `${payload}.${this.sign(payload).toString('base64url')}`;
  }

  /** The link's content, or null: forged, damaged or expired. */
  read(raw: string): Ticket | null {
    const [payload, sig, ...rest] = raw.split('.');
    if (!payload || !sig || rest.length) return null;
    const given = Buffer.from(sig, 'base64url');
    const want = this.sign(payload);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    const t = Ticket.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    return t.success && t.data.exp > this.now() ? t.data : null;
  }
}
