/**
 * What a visitor of the demo may do (ADR 0028). Everyone on the internet is one, so what is not listed here is refused: a new
 * core command stays closed until somebody decides otherwise. The commands of the modules are open as far as the role of a
 * member goes: they reach nothing but the visitor's own workspace.
 */
import { KolesError, type CommandGuard } from '../kernel.ts';
import { RateLimit } from '../rate-limit.ts';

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
]);

const MiB = 1024 * 1024;

export const DEMO_LIMITS = {
  /** New workspaces for one address in an hour: an office behind one address, not a script. */
  entriesPerHour: 10,
  /** Of one visitor. The app itself marks what was read, so a busy person makes dozens. */
  commandsPerMinute: 120,
  requestsPerMinute: 600,
  /** Between two resets, of one workspace: what a person types is far below. */
  commands: 3000,
  inputBytes: 2 * MiB,
  bodyBytes: 256 * 1024,
  /** Tabs and devices of one visitor. */
  sockets: 5,
  fileBytes: 2 * MiB,
  files: 10,
  /** Files of all visitors together, and by how much the database may grow, until everything is wiped ahead of time. */
  allFileBytes: 512 * MiB,
  databaseBytes: 1024 * MiB,
} as const;

/** Counts of one life of the demo: `clear` begins the next. */
export class Budget {
  private readonly perMinute: RateLimit;
  private readonly requests: RateLimit;
  private readonly used = new Map<string, { commands: number; bytes: number; files: number }>();
  private fileBytes = 0;

  constructor(now: () => number) {
    this.perMinute = new RateLimit(DEMO_LIMITS.commandsPerMinute, 60_000, now);
    this.requests = new RateLimit(DEMO_LIMITS.requestsPerMinute, 60_000, now);
  }

  private of(tenantId: string) {
    let u = this.used.get(tenantId);
    if (!u) this.used.set(tenantId, (u = { commands: 0, bytes: 0, files: 0 }));
    return u;
  }

  /** The kernel asks before every command a person runs, each step of a batch too. */
  readonly guard: CommandGuard = (req) => {
    if (req.command.startsWith('core.') && !DEMO_COMMANDS.has(req.command)) throw new KolesError('forbidden', 'This is switched off in the demo.');
    this.wait(this.perMinute.take(req.actorId));
    const u = this.of(req.tenantId);
    const bytes = JSON.stringify(req.input ?? null).length;
    if (u.commands >= DEMO_LIMITS.commands || u.bytes + bytes > DEMO_LIMITS.inputBytes) throw new KolesError('quota_exceeded', 'This demo workspace is full. It starts afresh at the next reset.');
    u.commands++;
    u.bytes += bytes;
  };

  request(accountId: string): void {
    this.wait(this.requests.take(accountId));
  }

  /** Room for one more file. Counted for good: deleting it gives nothing back until the reset. */
  file(tenantId: string, bytes: number): void {
    const u = this.of(tenantId);
    if (u.files >= DEMO_LIMITS.files) throw new KolesError('quota_exceeded', `The demo takes ${DEMO_LIMITS.files} pictures per workspace.`);
    if (this.fileBytes + bytes > DEMO_LIMITS.allFileBytes) throw new KolesError('quota_exceeded', 'The demo takes no more pictures until the next reset.');
    u.files++;
    this.fileBytes += bytes;
  }

  clear(): void {
    this.used.clear();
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

/** The body of an upload, checked: small enough and a picture, whatever the request called it. */
export async function pictureOf(body: ReadableStream<Uint8Array> | null): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string }> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > DEMO_LIMITS.fileBytes) throw new KolesError('file_too_large', `The demo takes pictures up to ${DEMO_LIMITS.fileBytes / MiB} MB.`, { maxBytes: DEMO_LIMITS.fileBytes });
    parts.push(part);
  }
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
