/**
 * What a visitor of the demo may do (ADR 0029). Everyone on the internet is one, and no two of them may reach each other, so what
 * is not listed here is refused: a new module, command, query or address stays closed until somebody decides otherwise.
 */
import { isIPv6 } from 'node:net';
import { as, CORE_ROLE } from '../db.ts';
import { KolesError, type CommandGuard, type IdGuard, type WriteMeter } from '../kernel.ts';
import { Gate, RateLimit } from '../rate-limit.ts';
import { AUDIENCE_MEMBERS } from '../system.ts';

/** Every command a visitor may run. The people of a workspace are its seeded colleagues: there is nobody else to add or to write to. */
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
  'core.inbox.done',
  'core.inbox.later',
  'core.inbox.restore',
  'core.relation.link',
  'core.relation.unlink',
  'core.undo',

  'messenger.channel.create',
  'messenger.channel.update',
  'messenger.channel.setMode',
  'messenger.channel.archive',
  'messenger.channel.restore',
  'messenger.channel.join',
  'messenger.channel.leave',
  'messenger.dm.open',
  'messenger.member.add',
  'messenger.member.remove',
  'messenger.read.mark',
  'messenger.read.topic',
  'messenger.topic.setTitle',
  'messenger.status.set',
  'messenger.message.forward',
  'messenger.sidebar.arrange',
  'messenger.decision.record',
  'messenger.decision.update',
  'messenger.decision.supersede',
  'messenger.object.read',

  'tasks.project.create',
  'tasks.project.update',
  'tasks.project.setWorkflow',
  'tasks.project.duplicate',
  'tasks.project.delete',
  'tasks.project.restore',
  'tasks.project.shareCadence',
  'tasks.task.create',
  'tasks.task.update',
  'tasks.task.check',
  'tasks.task.complete',
  'tasks.task.skip',
  'tasks.task.delete',
  'tasks.task.restore',
  'tasks.task.purge',
  'tasks.task.duplicate',
  'tasks.task.markDuplicate',
  'tasks.task.follow',
  'tasks.task.discard',
  'tasks.task.linkMessage',
  'tasks.task.unlinkMessage',
  'tasks.dependency.add',
  'tasks.dependency.remove',
  'tasks.label.create',
  'tasks.label.update',
  'tasks.label.delete',
  'tasks.label.restore',
  'tasks.reminder.create',
  'tasks.reminder.delete',
  'tasks.reminder.restore',
  'tasks.template.create',
  'tasks.template.update',
  'tasks.template.delete',
  'tasks.template.restore',
  'tasks.template.apply',
  'tasks.view.create',
  'tasks.view.update',
  'tasks.view.delete',
  'tasks.view.restore',
  'tasks.baseline.take',
  'tasks.baseline.delete',
  'tasks.baseline.restore',
  'tasks.cadence.update',
  'tasks.cycle.update',
]);

/**
 * Every address of the API a demo answers at; `:x` is one segment. The rest does not exist in it: files, invites, spaces, tokens, MCP,
 * OAuth, webhooks, push, AI, and whatever a later release adds.
 */
export const DEMO_ROUTES: readonly string[] = [
  'GET /v1/health',
  'GET /v1/auth-config',
  'POST /v1/demo/enter',
  'POST /api/auth/sign-out',
  'GET /v1/accounts',
  'POST /v1/accounts/sign-out',
  'GET /v1/me',
  'PUT /v1/me/time-zone',
  'GET /v1/sync/bootstrap',
  'GET /v1/sync/changes',
  'GET /v1/ws',
  'POST /v1/commands/:name',
  'POST /v1/batch',
  'POST /v1/undo',
  'POST /v1/queries/tasks.task.activity',
  'POST /v1/queries/tasks.task.byKey',
  'POST /v1/queries/tasks.task.statusSince',
  'POST /v1/queries/tasks.task.trash',
  'GET /v1/entities',
  'GET /v1/entities/page',
  'GET /v1/entities/:id',
  'GET /v1/messages/:id/revisions',
  'GET /v1/search',
];
const ROUTES = DEMO_ROUTES.map((r) => new RegExp(`^${r.replaceAll('.', '\\.').replace(/:\w+/g, '[^/]+')}$`));
/** The API, as opposed to the files of the app and its pages. */
const API = /^\/(?:v1|api|internal|mcp|oauth|\.well-known)(?:\/|$)/;

/** Whether a demo has this at all. Of everything that is not the API it has the app: pages and files, which are only read. */
export function demoAnswers(method: string, path: string): boolean {
  const m = method === 'HEAD' ? 'GET' : method;
  return API.test(path) ? ROUTES.some((r) => r.test(`${m} ${path}`)) : m === 'GET';
}

/**
 * How every id made for a workspace begins: 48 bits of the id of its tenant. An id is unique in the whole database, so a visitor who
 * could choose any would learn from a refusal that somebody elsewhere has it, and two of them could talk that way. Of ids that begin
 * so, nobody else has any.
 */
export const ownIds = (tenantId: string) => tenantId.slice(0, 13);

/** An id, or the scope of a baseline. */
const ID = /^(?:\w+:)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
/** What people write, and names of columns on a screen: nothing is looked up by these. */
const WORDS = new Set(['body', 'title', 'name', 'description', 'text', 'topic', 'note', 'goal', 'collapsed', 'closedLanes']);

/** Every id an input names, as a value or as a key. */
function idsIn(v: unknown): string[] {
  if (typeof v === 'string') return [ID.exec(v)?.[1]?.toLowerCase() ?? []].flat();
  if (!v || typeof v !== 'object') return [];
  return Array.isArray(v) ? v.flatMap(idsIn) : Object.entries(v).flatMap(([key, x]) => (WORDS.has(key) ? [] : [...idsIn(key), ...idsIn(x)]));
}

/**
 * A command may name only what is of its workspace: ids that begin as its own do, and the few that the server made. Anything else is
 * refused here, before the command could look for it: a foreign key, unlike everything else, also finds what is in other spaces. The
 * answer depends on nothing outside the workspace, and is the same whether the id exists or not.
 */
export const demoIds: IdGuard = async ({ tenantId, input }, tx) => {
  const own = ownIds(tenantId);
  const ids = [...new Set(idsIn(input))].filter((id) => !id.startsWith(own) && id !== AUDIENCE_MEMBERS);
  if (!ids.length) return;
  await as(tx, CORE_ROLE);
  const { rows } = await tx.query(
    `select id::text as id from core.entity where id = any($1::uuid[])
     union select account_id::text from core.membership where account_id = any($1::uuid[])
     union select id::text from core.relation where id = any($1::uuid[])
     union select id::text from core.command_tx where id = any($1::uuid[])
     union select s->>'id' from core.entity p cross join lateral jsonb_array_elements(p.data->'statuses') s where p.type = 'tasks.project' and s->>'id' = any($1::text[])
     union select data->>'statusId' from core.entity where type = 'tasks.task' and data->>'statusId' = any($1::text[])`,
    [ids],
  );
  const has = new Set(rows.map((r) => r.id as string));
  if (ids.some((id) => !has.has(id))) throw new KolesError('bad_input', `There is nothing with this id in the workspace. In the demo the id of something new begins with ${own}`);
};

const MiB = 1024 * 1024;

export const DEMO_LIMITS = {
  /** New workspaces for one address in an hour: an office behind one address, not a script. */
  entriesPerHour: 10,
  /** Requests of one address, whoever sends them, signed in or not; and of those the ones that may write. */
  addressPerMinute: 1200,
  addressWritesPerMinute: 300,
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
  /** Two tabs of one visitor: nobody else has this workspace. */
  sockets: 2,
  /** How long a workspace stays open to who entered it: after the last thing they did, and in all. */
  idleMs: 3_600_000,
  sessionMs: 4 * 3_600_000,
  /** How long a request may take to arrive. */
  requestMs: 35_000,
  headersMs: 10_000,
  /** Connections beside the sockets of all visitors. */
  connections: 200,
  /** By how much the database may grow until everything is wiped ahead of time. */
  databaseBytes: 1024 * MiB,
  /**
   * What goes out in a UTC day (KOLES_DEMO_TRAFFIC_MB): a host gives so much and then switches the demo off or sends a bill. And the
   * shares of one visitor and of one address.
   */
  trafficMb: 1000,
  visitorShare: 0.1,
  addressShare: 0.25,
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
  ask(who: { visitor?: string; address: string }): void {
    this.today();
    const retryAfter = Math.ceil(((this.day + 1) * DAY - this.now()) / 1000);
    const back = `Come back after midnight UTC, in about ${Math.ceil(retryAfter / 3600)} h.`;
    if (this.all >= this.max) throw new KolesError('unavailable', `The demo has sent all it may send in a day. ${back}`, { retryAfter });
    if (this.took(who.address) >= this.max * DEMO_LIMITS.addressShare || (who.visitor && this.took(who.visitor) >= this.max * DEMO_LIMITS.visitorShare))
      throw new KolesError('rate_limited', `This is as much as the demo sends to one visitor in a day. ${back}`, { retryAfter });
  }

  sent(bytes: number, who: { visitor?: string; address: string }): void {
    this.today();
    const before = this.all;
    this.all += bytes;
    if (before < this.max && this.all >= this.max) console.warn(`[demo] ${Math.round(this.all / MiB)} MB sent today, which is the limit (KOLES_DEMO_TRAFFIC_MB): closed until midnight UTC`);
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

export const switchedOff = (code: 'forbidden' | 'not_found') => new KolesError(code, 'This is switched off in the demo.');
const full = () => new KolesError('quota_exceeded', 'This demo workspace is full. It starts afresh at the next reset.');

const groups = (s = '') => s.split(':').filter(Boolean);
/** The four numbers of an IPv4 address or the eight groups of an IPv6 one, however it is written; null — it is neither. */
function partsOf(ip: string): string[] | null {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4) return v4.split('.');
  if (!isIPv6(ip)) return null;
  // the URL parser writes every form of an address in the same way
  const [left = '', right] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::');
  const zeros = right === undefined ? 0 : 8 - groups(left).length - groups(right).length;
  return [...groups(left), ...Array<string>(zeros).fill('0'), ...groups(right)];
}

/** Whom an address counts as, for the limits. With IPv6 a home has 2^64 of them, so its network (/64) is one visitor. */
export function networkOf(ip: string | null): string {
  if (!ip) return 'unknown';
  const parts = partsOf(ip);
  if (!parts) return ip;
  return parts.length === 4 ? parts.join('.') : `${parts.slice(0, 4).join(':')}::/64`;
}

/**
 * Cloudflare WARP and iCloud Private Relay: one person comes out of them at another address with every connection, and with Private Relay
 * also at another operator (Cloudflare, Akamai, Fastly). From Apple's list (https://mask-api.icloud.com/egress-ip-ranges.csv) and from
 * what WARP was seen to use, January 2027. Whoever comes from a range that is missing here has the ordinary rule.
 */
const RELAY = /^(?:104\.28|140\.248|146\.75|172\.22[4-6])\.|^(?:2606:54c[0-9a-f]|2a02:26f7|2a04:4e41|2a09:bac[0-7]):/;

/** Where a request comes from: the address, and the wider place it may move in. */
export interface Origin {
  address: string;
  place: string;
}

/**
 * The key to a workspace beside its cookie (`Seats`). Many people have another address every minute, so the place is wider than the address:
 * a /16, or a /48 with IPv6, in one country, and the relays above are one place in each country. Without a country ('' — nobody we trust names
 * it) a relay has the ordinary rule, or it would be one place for the whole world. The browser is a part of it, because a place has many
 * people. It proves nothing about a person: somebody there who has the cookie and says the same browser comes in.
 */
export function originOf(ip: string | null, country = '', browser = ''): Origin {
  const parts = ip ? partsOf(ip) : null;
  const v4 = parts?.length === 4;
  let area = networkOf(ip);
  if (parts && country && RELAY.test(parts.join(v4 ? '.' : ':'))) area = 'relay';
  else if (parts) area = v4 ? `${parts.slice(0, 2).join('.')}.0.0/16` : `${parts.slice(0, 3).join(':')}::/48`;
  return { address: networkOf(ip), place: [area, country, browser].join('\n') };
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
  private readonly writes: RateLimit;
  private readonly gate = new Gate(DEMO_LIMITS.atOnce, Number.POSITIVE_INFINITY);
  private readonly traffic: Traffic;
  /** Requests that have their turn or wait for it, by account. */
  private readonly here = new Map<string, number>();
  private used = new Map<string, { commands: number; bytes: number; records: number; recordBytes: number }>();

  constructor(now: () => number, trafficBytes: number = DEMO_LIMITS.trafficMb * MiB) {
    this.traffic = new Traffic(trafficBytes, now);
    this.perMinute = new RateLimit(DEMO_LIMITS.commandsPerMinute, 60_000, now);
    this.requests = new RateLimit(DEMO_LIMITS.requestsPerMinute, 60_000, now);
    this.addresses = new RateLimit(DEMO_LIMITS.addressPerMinute, 60_000, now);
    this.writes = new RateLimit(DEMO_LIMITS.addressWritesPerMinute, 60_000, now);
  }

  private of(tenantId: string) {
    let u = this.used.get(tenantId);
    if (!u) this.used.set(tenantId, (u = { commands: 0, bytes: 0, records: 0, recordBytes: 0 }));
    return u;
  }

  /** The kernel asks before every command a person runs, each step of a batch and an undo too. */
  readonly guard: CommandGuard = (req) => {
    if (!DEMO_COMMANDS.has(req.command)) throw switchedOff('forbidden');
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

  /** Before anything else of a request; `write` — it is not one that only reads. */
  address(ip: string | null, write = false): void {
    this.wait(this.addresses.take(networkOf(ip)) || (write ? this.writes.take(networkOf(ip)) : 0));
    this.traffic.ask(keysOf({ ip }));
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

  clear(): void {
    this.used = new Map();
  }

  private wait(seconds: number): void {
    if (seconds) throw new KolesError('rate_limited', `Too many requests for the demo. Try again in ${seconds} s.`, { retryAfter: seconds });
  }
}
