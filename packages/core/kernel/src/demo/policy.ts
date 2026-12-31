/**
 * What a visitor of the demo may do (ADR 0028). Everyone on the internet is one, so what is not listed here is refused: a new
 * core command stays closed until somebody decides otherwise. The commands of the modules are open as far as the role of a
 * member goes: they reach nothing but the visitor's own workspace.
 */
import { isIPv6 } from 'node:net';
import { KolesError, type CommandGuard, type WriteMeter } from '../kernel.ts';
import { Gate, RateLimit } from '../rate-limit.ts';

export const DEMO_COMMANDS: ReadonlySet<string> = new Set([
  'core.account.setTimeZone',
  'core.discussion.create',
  'core.discussion.update',
  'core.discussion.archive',
  'core.discussion.restore',
  'core.message.post',
  'core.message.edit',
  'core.message.delete',
  'core.message.restore',
  'core.message.react',
  'core.message.unreact',
  'core.file.create',
  'core.file.delete',
  'core.file.restore',
  'core.inbox.done',
  'core.inbox.later',
  'core.inbox.restore',
  'core.relation.link',
  'core.relation.unlink',
  'core.undo',
]);

const MiB = 1024 * 1024;

export const DEMO_LIMITS = {
  /** New workspaces for one address in an hour: an office behind one address, not a script. */
  entriesPerHour: 10,
  /** Requests of one address, whoever sends them, signed in or not. */
  addressPerMinute: 1200,
  /** Of one visitor. The app itself marks what was read, so a busy person makes dozens. */
  commandsPerMinute: 120,
  requestsPerMinute: 600,
  /** Requests of one visitor at the same time, the others wait: each may hold a connection to the database, and there are twenty. */
  atOnce: 3,
  /** And how many may wait: each keeps the first part of its body in memory. */
  waiting: 50,
  /** Between two resets, of one workspace: what a person types is far below. */
  commands: 3000,
  inputBytes: 2 * MiB,
  /** What those commands may write, their own content included: a copy of a project is one short command and hundreds of records. */
  records: 3000,
  recordBytes: 4 * MiB,
  bodyBytes: 256 * 1024,
  /** Tabs and devices of one visitor. */
  sockets: 5,
  fileBytes: 2 * MiB,
  files: 10,
  /** Attempts, successful or not; at the same time by one visitor and by all, because each is held in memory; and how long one may take. */
  uploadsPerTenMinutes: 30,
  uploadsAtOnce: 2,
  addressUploadsAtOnce: 3,
  allUploadsAtOnce: 8,
  uploadMs: 30_000,
  /** How long a request may take to arrive; an upload's own time is over a little earlier, and it says so. */
  requestMs: 35_000,
  headersMs: 10_000,
  /** Connections beside the sockets of all visitors. */
  connections: 200,
  /** Files of all visitors together, and by how much the database may grow, until everything is wiped ahead of time. */
  allFileBytes: 512 * MiB,
  databaseBytes: 1024 * MiB,
  /**
   * What goes out in a UTC day (KOLES_DEMO_TRAFFIC_MB): a host gives so much and then switches the demo off or sends a bill. The shares of
   * one visitor and of one address, and the one after which there are no more pictures, so that the rest lasts longer.
   */
  trafficMb: 1000,
  visitorShare: 0.1,
  addressShare: 0.25,
  picturesShare: 0.75,
  /** An answer without its body: the line, the headers and what carries them. */
  answerBytes: 500,
} as const;

const DAY = 86_400_000;
/** Addresses and visitors remembered with what they took; above it those who took little are forgotten. */
const REMEMBERED = 10_000;

/** What went out today. A reset does not begin it anew: the host goes on counting too. A restart does. */
class Traffic {
  private day = 0;
  private all = 0;
  private readonly by = new Map<string, number>();
  private readonly max: number;
  private readonly now: () => number;
  constructor(max: number, now: () => number) {
    this.max = max;
    this.now = now;
  }

  private today(): void {
    const day = Math.floor(this.now() / DAY);
    if (day === this.day) return;
    this.day = day;
    this.all = 0;
    this.by.clear();
  }

  /** Throws when these have had their share, or everybody together. */
  ask(who: { visitor?: string; address: string }, picture = false): void {
    this.today();
    const retryAfter = Math.ceil(((this.day + 1) * DAY - this.now()) / 1000);
    const back = `Come back after midnight UTC, in about ${Math.ceil(retryAfter / 3600)} h.`;
    if (this.all >= this.max) throw new KolesError('unavailable', `The demo has sent all it may send in a day. ${back}`, { retryAfter });
    if (picture && this.all >= this.max * DEMO_LIMITS.picturesShare) throw new KolesError('rate_limited', `The demo shows no more pictures today. ${back}`, { retryAfter });
    if (this.took(who.address) >= this.max * DEMO_LIMITS.addressShare || (who.visitor && this.took(who.visitor) >= this.max * DEMO_LIMITS.visitorShare))
      throw new KolesError('rate_limited', `This is as much as the demo sends to one visitor in a day. ${back}`, { retryAfter });
  }

  sent(bytes: number, who: { visitor?: string; address: string }): void {
    this.today();
    const before = this.all;
    this.all += bytes;
    for (const [share, what] of [[DEMO_LIMITS.picturesShare, 'no more pictures'], [1, 'closed']] as const)
      if (before < this.max * share && this.all >= this.max * share) console.warn(`[demo] ${Math.round(this.all / MiB)} MB sent today, the limit is ${Math.round(this.max / MiB)} (KOLES_DEMO_TRAFFIC_MB): ${what} until midnight UTC`);
    for (const key of [who.address, who.visitor]) if (key) this.by.set(key, this.took(key) + bytes);
    if (this.by.size > REMEMBERED) for (const [key, n] of this.by) if (n < this.max / 1000) this.by.delete(key);
  }

  private took(key: string): number {
    return this.by.get(key) ?? 0;
  }
}

/** Who asks: the account, once it is known, and the address. */
export interface Visitor {
  accountId?: string;
  ip: string | null;
}
const keysOf = (v: Visitor) => ({ visitor: v.accountId, address: networkOf(v.ip) });

const full = () => new KolesError('quota_exceeded', 'This demo workspace is full. It starts afresh at the next reset.');

const groups = (s = '') => s.split(':').filter(Boolean);
/** Whom an address counts as. With IPv6 a home has 2^64 of them, so its network (/64) is one visitor. */
export function networkOf(ip: string | null): string {
  if (!ip) return 'unknown';
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4 || !isIPv6(ip)) return v4 ?? ip;
  // the URL parser writes every form of an address in the same way
  const [left = '', right] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::');
  const zeros = right === undefined ? 0 : 8 - groups(left).length - groups(right).length;
  return `${[...groups(left), ...Array<string>(zeros).fill('0'), ...groups(right)].slice(0, 4).join(':')}::/64`;
}

/** One fewer of these; none is no entry. */
function release(counts: Map<string, number>, key: string): void {
  const left = counts.get(key)! - 1;
  if (left) counts.set(key, left);
  else counts.delete(key);
}

/** Counts of one life of the demo: `clear` begins the next. */
export class Budget {
  private readonly perMinute: RateLimit;
  private readonly requests: RateLimit;
  private readonly addresses: RateLimit;
  private readonly attempts: RateLimit;
  private readonly gate = new Gate(DEMO_LIMITS.atOnce, Number.POSITIVE_INFINITY);
  private readonly traffic: Traffic;
  /** Requests that have their turn or wait for it, by account; uploads that are on their way, by address. */
  private readonly here = new Map<string, number>();
  private readonly sending = new Map<string, number>();
  private used = new Map<string, { commands: number; bytes: number; files: number; uploads: number; records: number; recordBytes: number }>();
  private fileBytes = 0;
  private uploads = 0;

  constructor(now: () => number, trafficBytes: number = DEMO_LIMITS.trafficMb * MiB) {
    this.traffic = new Traffic(trafficBytes, now);
    this.perMinute = new RateLimit(DEMO_LIMITS.commandsPerMinute, 60_000, now);
    this.requests = new RateLimit(DEMO_LIMITS.requestsPerMinute, 60_000, now);
    this.addresses = new RateLimit(DEMO_LIMITS.addressPerMinute, 60_000, now);
    this.attempts = new RateLimit(DEMO_LIMITS.uploadsPerTenMinutes, 600_000, now);
  }

  private of(tenantId: string) {
    let u = this.used.get(tenantId);
    if (!u) this.used.set(tenantId, (u = { commands: 0, bytes: 0, files: 0, uploads: 0, records: 0, recordBytes: 0 }));
    return u;
  }

  /** The kernel asks before every command a person runs, each step of a batch and an undo too. */
  readonly guard: CommandGuard = (req) => {
    if (req.command.startsWith('core.') && !DEMO_COMMANDS.has(req.command)) throw new KolesError('forbidden', 'This is switched off in the demo.');
    this.wait(this.perMinute.take(req.actorId));
    const u = this.of(req.tenantId);
    const bytes = Buffer.byteLength(JSON.stringify(req.input ?? null));
    if (u.commands >= DEMO_LIMITS.commands || u.bytes + bytes > DEMO_LIMITS.inputBytes) throw full();
    u.commands++;
    u.bytes += bytes;
  };

  /**
   * And before anything is written, also by an undo. What the server writes itself (the content of a new workspace, what follows an
   * event) takes room and is never refused. A command that is taken back later has still used its share.
   */
  readonly meter: WriteMeter = ({ tenantId, own, rows, bytes }) => {
    const u = this.of(tenantId);
    if (!own && (u.records + rows > DEMO_LIMITS.records || u.recordBytes + bytes > DEMO_LIMITS.recordBytes)) throw full();
    u.records += rows;
    u.recordBytes += bytes;
  };

  request(accountId: string): void {
    this.wait(this.requests.take(accountId));
  }

  /** Before anything else of a request; `picture` — it asks for one. */
  address(ip: string | null, picture = false): void {
    this.wait(this.addresses.take(networkOf(ip)));
    this.traffic.ask(keysOf({ ip }), picture);
  }

  /** The visitor's turn, a few requests at a time. What was sent while this one waited counts for it. */
  async turn<T>(who: Visitor & { accountId: string }, fn: () => Promise<T>): Promise<T> {
    const { accountId } = who;
    const n = this.here.get(accountId) ?? 0;
    if (n >= DEMO_LIMITS.atOnce + DEMO_LIMITS.waiting) this.wait(1);
    this.here.set(accountId, n + 1);
    try {
      return await this.gate.run(accountId, async () => {
        this.allow(who);
        return fn();
      });
    } finally {
      release(this.here, accountId);
    }
  }

  /** Throws when the visitor, their address or the whole demo has sent enough today. */
  allow(who: Visitor): void {
    this.traffic.ask(keysOf(who));
  }

  /** Counts the body of an answer or a message of a socket, before it goes: how much of it arrives is not known. */
  sent(bytes: number, who: Visitor): void {
    this.traffic.sent(bytes + DEMO_LIMITS.answerBytes, keysOf(who));
  }

  /**
   * One upload, from before its first byte is read: the place is taken at once and given back when nothing came of it. A file that was
   * stored is counted for good: deleting it gives nothing back until the reset.
   */
  async upload<T>(who: { tenantId: string; accountId: string; ip: string | null }, fn: (stored: (bytes: number) => void) => Promise<T>): Promise<T> {
    this.wait(this.attempts.take(who.accountId));
    const u = this.of(who.tenantId);
    if (u.files >= DEMO_LIMITS.files) throw new KolesError('quota_exceeded', `The demo takes ${DEMO_LIMITS.files} pictures per workspace.`);
    const address = networkOf(who.ip);
    const sending = this.sending.get(address) ?? 0;
    if (u.uploads >= DEMO_LIMITS.uploadsAtOnce || sending >= DEMO_LIMITS.addressUploadsAtOnce || this.uploads >= DEMO_LIMITS.allUploadsAtOnce) throw new KolesError('unavailable', 'Too many pictures at once for the demo. Try again in a moment.', { retryAfter: 5 });
    u.files++;
    u.uploads++;
    this.uploads++;
    this.sending.set(address, sending + 1);
    let bytes = 0;
    try {
      return await fn((n) => {
        if (this.fileBytes + n > DEMO_LIMITS.allFileBytes) throw new KolesError('quota_exceeded', 'The demo takes no more pictures until the next reset.');
        bytes = n;
        this.fileBytes += n;
      });
    } catch (e) {
      u.files--;
      // of the life that is counted now: a reset in the meantime has begun another
      if (this.of(who.tenantId) === u) this.fileBytes -= bytes;
      throw e;
    } finally {
      u.uploads--;
      this.uploads--;
      release(this.sending, address);
    }
  }

  clear(): void {
    this.used = new Map();
    this.fileBytes = 0;
  }

  private wait(seconds: number): void {
    if (seconds) throw new KolesError('rate_limited', `Too many requests for the demo. Try again in ${seconds} s.`, { retryAfter: seconds });
  }
}

/** What a picture's first bytes say it is; null — it is none of the four. SVG is a document with scripts and never passes. */
export function pictureType(b: Uint8Array): string | null {
  const text = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0x89 && text(1, 8) === 'PNG\r\n\x1a\n') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(text(0, 6))) return 'image/gif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** The body of an upload, checked: small enough, here in time and a picture, whatever the request called it. `length` — what it says of itself. */
export async function pictureOf(body: ReadableStream<Uint8Array> | null, length: number | null = null, ms: number = DEMO_LIMITS.uploadMs): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string }> {
  const large = () => new KolesError('file_too_large', `The demo takes pictures up to ${DEMO_LIMITS.fileBytes / MiB} MB.`, { maxBytes: DEMO_LIMITS.fileBytes });
  if (length !== null && length > DEMO_LIMITS.fileBytes) throw large();
  const parts: Uint8Array[] = [];
  let size = 0;
  let late = false;
  const reader = body?.getReader();
  // a cancelled body reads as a finished one
  const stop = () => void reader?.cancel().catch(() => {});
  const timer = setTimeout(() => {
    late = true;
    stop();
  }, ms);
  try {
    for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
      size += part.value.byteLength;
      if (size > DEMO_LIMITS.fileBytes) {
        stop();
        throw large();
      }
      parts.push(part.value);
    }
  } finally {
    clearTimeout(timer);
  }
  if (late) throw new KolesError('bad_input', 'The picture took too long to arrive.');
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  const mime = pictureType(bytes);
  if (!mime) throw new KolesError('bad_input', 'The demo takes only pictures: PNG, JPEG, GIF or WebP.');
  return { bytes, mime };
}
