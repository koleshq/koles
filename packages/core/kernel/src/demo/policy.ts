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
  allUploadsAtOnce: 8,
  uploadMs: 30_000,
  /** Files of all visitors together, and by how much the database may grow, until everything is wiped ahead of time. */
  allFileBytes: 512 * MiB,
  databaseBytes: 1024 * MiB,
} as const;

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

/** Counts of one life of the demo: `clear` begins the next. */
export class Budget {
  private readonly perMinute: RateLimit;
  private readonly requests: RateLimit;
  private readonly addresses: RateLimit;
  private readonly attempts: RateLimit;
  private readonly gate = new Gate(DEMO_LIMITS.atOnce, Number.POSITIVE_INFINITY);
  private used = new Map<string, { commands: number; bytes: number; files: number; uploads: number; records: number; recordBytes: number }>();
  private fileBytes = 0;
  private uploads = 0;

  constructor(now: () => number) {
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
    const bytes = JSON.stringify(req.input ?? null).length;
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

  address(ip: string | null): void {
    this.wait(this.addresses.take(networkOf(ip)));
  }

  /** The visitor's turn, a few requests at a time. */
  turn<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    return this.gate.run(accountId, fn);
  }

  /**
   * One upload, from before its first byte is read: the place is taken at once and given back when nothing came of it. A file that was
   * stored is counted for good: deleting it gives nothing back until the reset.
   */
  async upload<T>(who: { tenantId: string; accountId: string }, fn: (stored: (bytes: number) => void) => Promise<T>): Promise<T> {
    this.wait(this.attempts.take(who.accountId));
    const u = this.of(who.tenantId);
    if (u.files >= DEMO_LIMITS.files) throw new KolesError('quota_exceeded', `The demo takes ${DEMO_LIMITS.files} pictures per workspace.`);
    if (u.uploads >= DEMO_LIMITS.uploadsAtOnce || this.uploads >= DEMO_LIMITS.allUploadsAtOnce) throw new KolesError('unavailable', 'Too many pictures at once for the demo. Try again in a moment.', { retryAfter: 5 });
    u.files++;
    u.uploads++;
    this.uploads++;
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
