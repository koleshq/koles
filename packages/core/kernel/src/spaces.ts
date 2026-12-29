/**
 * Spaces and membership (ADR 0012, ADR 0016 §8): space = tenant, `personal | team`, in the URL by slug.
 * Every change here is a core command on the same bus as module commands (validation, role check, one
 * transaction, idempotency, audit): `core.space.create`, `core.invite.create|revoke|accept`,
 * `core.member.remove`, `core.member.setRole` (ADR 0019 §1), `core.space.leave`. S1 (ADR 0012 §3–4, ADR 0016 §8): `core.space.makeTeam` (personal → team,
 * one way), mail domains bound to a team space with a join policy (`core.domain.add|setPolicy|remove`) and requests to
 * join by such a domain (`core.join.request|approve|decline|reopen`) — each request is the graph entity
 * `core.join_request` its owners and admins see, and an inbox item for each of them.
 *
 * Cross-space reads (an account's spaces, invites waiting for an address, the spaces bound to its mail domain) run under
 * the system role, which 0004_identity_security and 0026_join_security grant exactly those reads. A space is never shown
 * to anyone outside it except to a verified address on a domain bound to it with a policy other than `off` (grill S8):
 * to everyone else "join" answers exactly as for a space that does not exist.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, SYSTEM_ROLE, type Tx } from './db.ts';
import { KolesError, type Kernel, type KernelCommandContext } from './kernel.ts';
import type { Effect, EntityChange, NotifyInput, Role, Source } from './manifest.ts';
import { journalMember, type GraphWriter } from './graph.ts';
import { notify } from './inbox.ts';
import { isSystemEmail, SYSTEM_ACTOR_ID } from './system.ts';
import { escapeHtml } from './mailer.ts';

/** Public mail domains (identity-spaces-grill S3): a personal space is created only for these. */
export const PUBLIC_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com',
  'proton.me', 'protonmail.com', 'yandex.ru', 'yandex.com', 'ya.ru', 'mail.ru', 'aol.com',
]);
export const isPublicDomain = (email: string) => {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  return PUBLIC_DOMAINS.has(domain) || /^gmx\.(?:[a-z]{2,3}|co\.uk)$/.test(domain);
};

export const INVITE_DAYS = 7;
/** Spaces one account may own: each brings its own file quota. */
export const MAX_OWNED_SPACES = 50;

/** Control and text-direction characters: a name goes into letters and must read there as it was typed. */
// oxlint-disable-next-line no-control-regex -- finding control characters is the point
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/;
export const hasControls = (s: string) => CONTROLS.test(s);
/** A person's name is at most this long. */
export const NAME_MAX = 80;
/** A name from outside (Google) as this server keeps it. */
export const plainName = (s: string | null | undefined) => (s ?? '').split(CONTROLS).join(' ').trim().slice(0, NAME_MAX);
const SPACE_NAME = z.string().trim().min(1).max(80).refine((s) => !hasControls(s), 'a name is one line of plain text');
/** First path segments the web app owns; a team slug never takes them. `p` is the personal prefix (`/p/alex`). */
const RESERVED = new Set(['p', 'api', 'v1', 'mcp', 'oauth', 'login', 'setup', 'invite', 'new', 'spaces', 'dev', 'assets', 'settings', 'auth', 'internal', 'www', 'app', 'admin']);

const TRANSLIT: Record<string, string> = Object.fromEntries(
  'а:a б:b в:v г:g д:d е:e ё:e ж:zh з:z и:i й:y к:k л:l м:m н:n о:o п:p р:r с:s т:t у:u ф:f х:h ц:ts ч:ch ш:sh щ:sch ъ: ы:y ь: э:e ю:yu я:ya'
    .split(' ')
    .map((p) => p.split(':') as [string, string]),
);

/** Name → url-safe slug: lowercase ascii words joined by `-`, ≤ 40 chars. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[а-яё]/g, (ch) => TRANSLIT[ch] ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return s || 'space';
}

/** Base slug for a new space; team slugs never collide with the personal `p-` namespace or app routes. */
export function baseSlug(kind: 'personal' | 'team', source: string): string {
  if (kind === 'personal') return `p-${slugify(source)}`;
  let s = slugify(source);
  if (s.startsWith('p-')) s = `p${s.slice(2)}`;
  return RESERVED.has(s) ? `${s}-space` : s;
}

async function uniqueSlug(tx: Tx, base: string) {
  const taken = new Set((await tx.query(`select slug from core.tenant where slug = $1 or slug like $1 || '-%'`, [base])).rows.map((r) => r.slug as string));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

let zones: Set<string> | undefined;
/**
 * An IANA time zone name → its canonical spelling (ADR 0017 §2), or null: only names `Intl` resolves to one of
 * `Intl.supportedValuesOf('timeZone')` or to `UTC`. Offsets (`+03:00`), abbreviations and empty strings are refused.
 */
export function canonicalTimeZone(name: string): string | null {
  const raw = name.trim();
  if (!raw || /^[+-]/.test(raw)) return null;
  let canon: string;
  try {
    canon = new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  zones ??= new Set(Intl.supportedValuesOf('timeZone'));
  if (canon === 'UTC' || canon === 'Etc/UTC') return 'UTC';
  return zones.has(canon) ? canon : null;
}

/* ------------------------------------------------------------------ core commands */

export interface CoreCommandContext {
  tx: Tx;
  kernel: Kernel;
  tenantId: string;
  actorId: string;
  source: Source;
  /** The actor's role in the space, null when not a member (account-scoped commands only). */
  role: Role | null;
  /** Runs after the transaction commits (letters, module enabling) — never on an idempotent replay. */
  after(fn: () => Promise<void>): void;
}

export interface CoreCommandDef<I extends z.ZodType = z.ZodType> {
  input: I;
  description: string;
  /**
   * `space` — runs in the caller's current space; `account` — the entry point decides the space (a new one for
   * create, the invite's for accept), so these are not reachable through `/v1/commands`.
   */
  scope: 'space' | 'account';
  /** Roles allowed to run it; `any` = no membership required (the handler checks what it needs). */
  roles: readonly Role[] | 'any';
  /** As `CommandDef.effect` (ADR 0023): absent — `destructive`. */
  effect?: Effect;
  examples?: readonly unknown[];
  /** `false` — never through an API token, whatever its scopes. */
  token?: false;
  /** What the audit log keeps of the input (secrets never reach it). */
  audit?: (input: z.infer<I>) => unknown;
  handler: (ctx: CoreCommandContext, input: z.infer<I>) => Promise<unknown>;
}

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const ALL: readonly Role[] = ['owner', 'admin', 'member', 'guest'];
const MANAGERS: readonly Role[] = ['owner', 'admin'];

async function notifyTenant(tx: Tx, tenantId: string) {
  await tx.query(`select pg_notify('koles_tenant', $1)`, [tenantId]);
}

async function removeMember(ctx: CoreCommandContext, accountId: string) {
  const { tx } = ctx;
  const target = (await tx.query(`select role from core.membership where account_id = $1`, [accountId])).rows[0] as { role: Role } | undefined;
  if (!target) throw new KolesError('not_found', 'not a member of this space');
  if (target.role === 'owner') {
    if (ctx.actorId !== accountId && ctx.role !== 'owner') throw new KolesError('forbidden', 'only an owner may remove an owner');
    const owners = Number((await tx.query(`select count(*) from core.membership where role = 'owner'`)).rows[0].count);
    if (owners <= 1) throw new KolesError('last_owner', 'the last owner cannot leave or be removed — make someone else an owner first');
  }
  await tx.query(`delete from core.membership where account_id = $1`, [accountId]);
  await memberChanged(ctx, accountId, null, target.role);
  if (MANAGERS.includes(target.role)) await refreshRequests(ctx);
  await notifyTenant(tx, ctx.tenantId);
  return { accountId };
}

/**
 * A membership changed (ADR 0019 §1): one journal record for the person — what the members marker of an audience opens or
 * closes to them reaches their stream, read live; no entity row is rewritten. `role` null — no longer a member.
 */
async function memberChanged(ctx: CoreCommandContext, accountId: string, role: Role | null, prevRole: Role | null) {
  const w = (ctx as KernelCommandContext).graph;
  await journalMember(w ?? { tx: ctx.tx, tenantId: ctx.tenantId }, accountId, role, prevRole);
}

/**
 * Change a member's role (ADR 0012, ADR 0019 §1): owners and admins; making or unmaking an owner — an owner only; the last
 * owner stays. What the role opens (a guest made a member sees every public channel) follows on read — no entity is rewritten.
 */
async function setRole(ctx: CoreCommandContext, accountId: string, role: Role) {
  const { tx } = ctx;
  const target = (await tx.query(`select role from core.membership where account_id = $1 for update`, [accountId])).rows[0] as { role: Role } | undefined;
  if (!target) throw new KolesError('not_found', 'not a member of this space');
  if (target.role === role) return { accountId, role, changed: false };
  if ((target.role === 'owner' || role === 'owner') && ctx.role !== 'owner') throw new KolesError('forbidden', 'only an owner makes or unmakes an owner');
  if (target.role === 'owner') {
    const owners = Number((await tx.query(`select count(*) from core.membership where role = 'owner'`)).rows[0].count);
    if (owners <= 1) throw new KolesError('last_owner', 'the last owner stays an owner — make someone else an owner first');
  }
  await teamOnly(tx, ctx.tenantId);
  await tx.query(`update core.membership set role = $2 where account_id = $1`, [accountId, role]);
  await memberChanged(ctx, accountId, role, target.role);
  if (MANAGERS.includes(target.role) !== MANAGERS.includes(role)) await refreshRequests(ctx); // who sees the join requests
  await notifyTenant(tx, ctx.tenantId);
  return { accountId, role, changed: true, was: target.role };
}

/* ------------------------------------------------------------------ domains and join requests (ADR 0012 §4, S1) */

export const DOMAIN_POLICIES = ['off', 'request', 'auto'] as const;
/** `off` — invite only; `request` — ask to join, an admin approves (the default, grill O3); `auto` — join instantly. */
export type DomainPolicy = (typeof DOMAIN_POLICIES)[number];
export const JOIN_TYPE = 'core.join_request';
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** The mail domain of an address, lowercase: `Jo@Acme.com` → `acme.com`. */
export const domainOf = (email: string) => email.trim().toLowerCase().split('@')[1] ?? '';
/** What a person typed as a domain → its stored form: `@Acme.com.` → `acme.com`. */
export const normalizeDomain = (raw: string) => raw.trim().toLowerCase().replace(/^@+/, '').replace(/\.$/, '');

/**
 * Why `account` may not bind `domain` to a space (ADR 0012 §4, grill S5), or null: a domain like example.com, never a
 * public mail provider, and only one the account has a verified address on (the light mode: no DNS, S3 adds that).
 */
export function domainRefusal(domain: string, account: { email: string; emailVerified: boolean }): { code: 'bad_input' | 'forbidden'; message: string } | null {
  if (domain.length > 253 || !DOMAIN_RE.test(domain)) return { code: 'bad_input', message: 'Enter a domain like example.com' };
  if (isPublicDomain(`x@${domain}`)) return { code: 'forbidden', message: `${domain} is a public mail provider — anyone can have an address there, so it can’t be bound to a space.` };
  if (!account.emailVerified || domainOf(account.email) !== domain) {
    return { code: 'forbidden', message: `You can bind only a domain you have a verified address on — you are ${account.email}.` };
  }
  return null;
}

/** The `core.join_request` snapshot clients sync — seen by the space's owners and admins while it waits. */
export interface JoinRequestData {
  accountId: string;
  email: string;
  name: string;
  /** The bound domain it came through. */
  domain: string;
  status: 'pending' | 'approved' | 'declined';
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

interface RequestRow {
  id: string;
  account_id: string;
  email: string;
  domain: string;
  status: JoinRequestData['status'];
  created_at: Date | string;
  decided_at: Date | string | null;
  decided_by: string | null;
  name: string;
}

const iso = (v: Date | string | null) => (v == null ? null : new Date(v).toISOString());

function writerOf(ctx: CoreCommandContext): GraphWriter {
  const w = (ctx as KernelCommandContext).graph;
  if (!w) throw new Error('join requests run on the kernel bus only');
  return w;
}

async function teamOnly(tx: Tx, tenantId: string) {
  const t = (await tx.query(`select name, slug, kind from core.tenant where id = $1`, [tenantId])).rows[0] as { name: string; slug: string; kind: string };
  if (t.kind === 'personal') throw new KolesError('conflict', 'a personal space has exactly one member — make it a team space first');
  return t;
}

async function managersOf(tx: Tx): Promise<string[]> {
  return ((await tx.query(`select account_id from core.membership where role in ('owner', 'admin') order by account_id`)).rows as Array<{ account_id: string }>).map((r) => r.account_id);
}

async function requestRow(tx: Tx, id: string): Promise<RequestRow | undefined> {
  return (await tx.query(`select r.*, a.name from core.join_request r join core.account a on a.id = r.account_id where r.id = $1 for update of r`, [id])).rows[0] as RequestRow | undefined;
}

/**
 * The request as the graph sees it: while it waits — an open entity of the space's owners and admins (their inbox items
 * follow it); approved — the new member's own (the admins' items leave with their sight of it); declined — deleted.
 */
async function writeRequest(w: GraphWriter, r: RequestRow, space: string) {
  const data: JoinRequestData = {
    accountId: r.account_id,
    email: r.email,
    name: r.name || r.email,
    domain: r.domain,
    status: r.status,
    createdAt: iso(r.created_at)!,
    decidedBy: r.decided_by,
    decidedAt: iso(r.decided_at),
  };
  const e: EntityChange = {
    id: r.id,
    type: JOIN_TYPE,
    title: r.status === 'approved' ? `Welcome to ${space}` : r.email,
    state: r.status === 'pending' ? 'open' : 'closed',
    audience: r.status === 'approved' ? [r.account_id] : await managersOf(w.tx),
    data: data as unknown as Record<string, unknown>,
    deleted: r.status === 'declined',
  };
  await w.kernel.writeCore(w, [e]);
}

/**
 * The core's own notification about a join request: the actor (the requester, or the admin who decided) need not see the
 * request itself, so the subject check is the recipients' only (they must see it — `notify` still skips who does not).
 */
async function notifyAsCore(w: GraphWriter, n: NotifyInput) {
  const sys: GraphWriter = { ...w, system: true };
  await notify(sys, 'core', n);
  w.lastSeq = sys.lastSeq;
}

/** Owners and admins changed: the requests that wait take the new set as their audience (a new admin sees them). */
async function refreshRequests(ctx: CoreCommandContext) {
  const w = (ctx as KernelCommandContext).graph;
  if (!w) return;
  const t = (await ctx.tx.query(`select name from core.tenant where id = $1`, [ctx.tenantId])).rows[0] as { name: string };
  const managers = (await managersOf(ctx.tx)).join(',');
  const rows = (await ctx.tx.query(`select r.id, e.audience from core.join_request r join core.entity e on e.id = r.id where r.status = 'pending'`)).rows as Array<{ id: string; audience: string[] | null }>;
  for (const r of rows) if ((r.audience ?? []).toSorted().join(',') !== managers) await writeRequest(w, (await requestRow(ctx.tx, r.id))!, t.name);
}

/** `/acme`, `/p/alex` — a space's path in the web app (ADR 0012 §6). */
export const spacePathOf = (slug: string) => (slug.startsWith('p-') ? `/p/${slug.slice(2)}` : `/${slug}`);

export const CORE_COMMANDS: Record<string, CoreCommandDef> = {
  // Account level, like core.space.create: the endpoint (PUT /v1/me/time-zone) runs it with tenantId = the account's
  // own id — there is no space; idempotency and audit are then journalled under the account.
  'core.account.setTimeZone': def({
    description: 'Set your time zone (IANA name, e.g. Europe/Moscow); jobs use it for your "today".',
    scope: 'account',
    roles: 'any',
    effect: 'write',
    input: z.object({ timeZone: z.string().max(64) }),
    handler: async (ctx, input) => {
      const timeZone = canonicalTimeZone(input.timeZone);
      if (!timeZone) throw new KolesError('bad_input', `${JSON.stringify(input.timeZone)} is not an IANA time zone name`);
      const r = await ctx.tx.query(`update core.account set time_zone = $2, updated_at = now() where id = $1 and kind = 'person'`, [ctx.actorId, timeZone]);
      if (!r.rowCount) throw new KolesError('forbidden', 'unknown account');
      return { timeZone };
    },
  }),

  'core.space.create': def({
    description: 'Create a space; the caller becomes its owner and every installed module is enabled.',
    scope: 'account',
    roles: 'any',
    effect: 'admin',
    input: z.object({ name: SPACE_NAME, kind: z.enum(['team', 'personal']).default('team') }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const me = (await tx.query(`select email from core.account where id = $1`, [ctx.actorId])).rows[0] as { email: string } | undefined;
      if (!me) throw new KolesError('forbidden', 'unknown account');
      if (input.kind === 'personal') {
        await as(tx, SYSTEM_ROLE);
        const has = (await tx.query(`select 1 from core.membership m join core.tenant t on t.id = m.tenant_id where m.account_id = $1 and t.kind = 'personal'`, [ctx.actorId])).rowCount;
        await as(tx, CORE_ROLE);
        if (has) throw new KolesError('conflict', 'this account already has a personal space');
      }
      await as(tx, SYSTEM_ROLE);
      const owned = Number((await tx.query(`select count(*) as n from core.membership where account_id = $1 and role = 'owner'`, [ctx.actorId])).rows[0].n);
      await as(tx, CORE_ROLE);
      if (owned >= MAX_OWNED_SPACES) throw new KolesError('conflict', `one account owns at most ${MAX_OWNED_SPACES} spaces`);
      const slug = await uniqueSlug(tx, baseSlug(input.kind, input.kind === 'personal' ? me.email.split('@')[0]! : input.name));
      await tx.query(`insert into core.tenant (id, name, slug, kind) values ($1, $2, $3, $4)`, [ctx.tenantId, input.name, slug, input.kind]);
      await tx.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'owner')`, [ctx.tenantId, ctx.actorId]);
      const k = ctx.kernel;
      ctx.after(async () => {
        // D37: a module may be for team spaces only (`ModuleManifest.spaces`) — the messenger
        // ADR 0025: without a license a paid module stays off, and the space is created all the same
        await k.licenseFor(k.moduleNames);
        for (const m of k.moduleNames) if (k.switchesOnIn(m, input.kind) && k.licensed(m)) await k.setEnabled(ctx.tenantId, ctx.actorId, m, true);
      });
      return { id: ctx.tenantId, slug, name: input.name, kind: input.kind };
    },
  }),

  'core.invite.create': def({
    description: 'Invite an email address to this team space; the letter carries a one-time link valid for 7 days.',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ email: z.email().transform((e) => e.trim().toLowerCase()), role: z.enum(['admin', 'member', 'guest']).default('member') }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const t = (await tx.query(`select name, kind from core.tenant where id = $1`, [ctx.tenantId])).rows[0] as { name: string; kind: string };
      if (t.kind === 'personal') throw new KolesError('conflict', 'a personal space has exactly one member — make it a team space first');
      if (isSystemEmail(input.email)) throw new KolesError('forbidden', 'the system account cannot be invited');
      const already = (await tx.query(`select 1 from core.membership m join core.account a on a.id = m.account_id where lower(a.email) = $1`, [input.email])).rowCount;
      if (already) throw new KolesError('conflict', `${input.email} is already a member`);
      const wait = ctx.kernel.takeInvite(ctx.actorId, ctx.tenantId);
      if (wait) throw new KolesError('rate_limited', `Too many invites. Try again in ${Math.ceil(wait / 60)} min.`, { retryAfter: wait });
      // Inviting again replaces the pending invite (a fresh link, a fresh week).
      await tx.query(`update core.invite set revoked_at = now() where lower(email) = $1 and accepted_at is null and revoked_at is null`, [input.email]);
      const token = randomBytes(24).toString('base64url');
      const id = randomUUID();
      const row = (
        await tx.query(
          `insert into core.invite (id, tenant_id, email, role, token_hash, invited_by, expires_at)
           values ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7)) returning expires_at`,
          [id, ctx.tenantId, input.email, input.role, hashToken(token), ctx.actorId, INVITE_DAYS],
        )
      ).rows[0] as { expires_at: Date };
      const inviter = (await tx.query(`select name, email from core.account where id = $1`, [ctx.actorId])).rows[0] as { name: string; email: string };
      const k = ctx.kernel;
      ctx.after(async () => {
        const link = `${k.publicUrl}/invite/${token}`;
        const letter = {
          to: input.email,
          subject: `${inviter.name} invited you to ${t.name} on Koles`,
          text: `${inviter.name} (${inviter.email}) invited you to the space “${t.name}” as ${input.role}.\n\nAccept: ${link}\n\nSign in with ${input.email} — the invite works only for this address. The link expires in ${INVITE_DAYS} days.`,
          html: `<p>${escapeHtml(inviter.name)} invited you to <b>${escapeHtml(t.name)}</b> as ${input.role}.</p><p><a href="${link}">Accept the invite</a></p><p>Sign in with ${escapeHtml(input.email)}. The link expires in ${INVITE_DAYS} days.</p>`,
        };
        // The invite is committed by now: say plainly that only the letter is missing.
        await k.mailer.send(letter).catch((e: unknown) => {
          console.error('[mail] an invite was not sent:', (e as Error).message);
          throw new KolesError('mail_failed', `The invite for ${input.email} is saved, but the email could not be sent. Check the mail settings and invite again.`);
        });
      });
      return { id, email: input.email, role: input.role, expiresAt: new Date(row.expires_at).toISOString() };
    },
  }),

  'core.invite.revoke': def({
    description: 'Revoke a pending invite of this space.',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, input) => {
      const r = await ctx.tx.query(`update core.invite set revoked_at = now() where id = $1 and accepted_at is null and revoked_at is null`, [input.id]);
      if (!r.rowCount) throw new KolesError('not_found', 'no such pending invite');
      return { id: input.id };
    },
  }),

  'core.invite.accept': def({
    description: 'Accept an invite (by link token or, for invites to your own address, by id). Only the account whose verified email is the invited one may accept.',
    scope: 'account',
    roles: 'any',
    effect: 'admin',
    input: z.union([z.object({ token: z.string().min(10) }), z.object({ id: z.uuid() })]),
    audit: (input) => ('id' in input ? { id: input.id } : { token: '[redacted]' }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const inv = (
        await tx.query(
          `select id, email, role, expires_at, accepted_at, revoked_at from core.invite where ${'id' in input ? 'id = $1' : 'token_hash = $1'} for update`,
          ['id' in input ? input.id : hashToken(input.token)],
        )
      ).rows[0] as { id: string; email: string; role: Role; expires_at: Date; accepted_at: Date | null; revoked_at: Date | null } | undefined;
      if (!inv) throw new KolesError('invite_invalid', 'this invite does not exist');
      if (ctx.actorId === SYSTEM_ACTOR_ID) throw new KolesError('forbidden', 'the system account cannot join a space');
      const me = (await tx.query(`select email, email_verified from core.account where id = $1`, [ctx.actorId])).rows[0] as { email: string; email_verified: boolean };
      if (!me.email_verified || me.email.toLowerCase() !== inv.email.toLowerCase()) {
        throw new KolesError('invite_email_mismatch', `this invite is for ${inv.email} — sign in with that address`);
      }
      if (inv.accepted_at && ctx.role) return { tenantId: ctx.tenantId, ...(await spaceRef(tx, ctx.tenantId)), role: ctx.role };
      if (inv.revoked_at || inv.accepted_at) throw new KolesError('invite_invalid', 'this invite is no longer valid');
      if (new Date(inv.expires_at).getTime() < Date.now()) throw new KolesError('invite_invalid', 'this invite has expired — ask for a new one');
      if (!ctx.role) {
        await tx.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, $3)`, [ctx.tenantId, ctx.actorId, inv.role]);
        await memberChanged(ctx, ctx.actorId, inv.role, null);
      }
      await tx.query(`update core.invite set accepted_at = now(), accepted_by = $2 where id = $1`, [inv.id, ctx.actorId]);
      if (!ctx.role && MANAGERS.includes(inv.role)) await refreshRequests(ctx); // a new admin sees the requests waiting
      await notifyTenant(tx, ctx.tenantId);
      return { tenantId: ctx.tenantId, ...(await spaceRef(tx, ctx.tenantId)), role: ctx.role ?? inv.role };
    },
  }),

  'core.member.remove': def({
    description: 'Remove a member from this space (owner/admin; only an owner removes an owner; the last owner stays).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ accountId: z.uuid() }),
    handler: (ctx, input) => removeMember(ctx, input.accountId),
  }),

  'core.member.setRole': def({
    description: 'Change a member’s role: owner, admin, member or guest (owners and admins; an owner only makes or unmakes an owner; the last owner stays). A guest made a member sees what every member sees at once; a member made a guest keeps only what they are added to.',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ accountId: z.uuid(), role: z.enum(['owner', 'admin', 'member', 'guest']) }),
    handler: (ctx, input) => setRole(ctx, input.accountId, input.role),
  }),

  'core.space.leave': def({
    description: 'Leave this space (the last owner cannot).',
    scope: 'space',
    roles: ALL,
    effect: 'admin',
    input: z.object({}),
    handler: (ctx) => removeMember(ctx, ctx.actorId),
  }),
  // S1 (ADR 0012 §3): a personal space becomes a team — one way, no data moves; the owner stays the owner, the slug
  // becomes a team slug (the URL changes; the client goes there).
  'core.space.makeTeam': def({
    description: 'Make this personal space a team space (one way): everything in it stays, then invite people.',
    scope: 'space',
    roles: ['owner'],
    effect: 'admin',
    input: z.object({ name: SPACE_NAME }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const t = (await tx.query(`select kind from core.tenant where id = $1`, [ctx.tenantId])).rows[0] as { kind: string };
      if (t.kind !== 'personal') throw new KolesError('conflict', 'this is a team space already');
      const slug = await uniqueSlug(tx, baseSlug('team', input.name));
      await tx.query(`update core.tenant set kind = 'team', name = $2, slug = $3 where id = $1`, [ctx.tenantId, input.name, slug]);
      // D37: the modules of team spaces that a personal one did not have come on now (never switched → first time)
      const k = ctx.kernel;
      const had = new Set(((await tx.query(`select module from core.tenant_module`)).rows as Array<{ module: string }>).map((r) => r.module));
      ctx.after(async () => {
        await k.licenseFor(k.moduleNames);
        for (const m of k.moduleNames) if (!had.has(m) && k.switchesOnIn(m, 'team') && !k.switchesOnIn(m, 'personal') && k.licensed(m)) await k.setEnabled(ctx.tenantId, ctx.actorId, m, true);
      });
      return { id: ctx.tenantId, slug, name: input.name, kind: 'team' };
    },
  }),

  'core.domain.add': def({
    description: 'Bind a mail domain to this team space: people with a verified address on it find the space when they sign in. Only a domain you have a verified address on, never a public one (gmail.com…). Policy: off | request (ask to join, default) | auto (join instantly).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ domain: z.string().max(260), policy: z.enum(DOMAIN_POLICIES).default('request') }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      await teamOnly(tx, ctx.tenantId);
      const domain = normalizeDomain(input.domain);
      const me = (await tx.query(`select email, email_verified from core.account where id = $1`, [ctx.actorId])).rows[0] as { email: string; email_verified: boolean };
      const why = domainRefusal(domain, { email: me.email, emailVerified: me.email_verified });
      if (why) throw new KolesError(why.code, why.message);
      const r = await tx.query(`insert into core.tenant_domain (tenant_id, domain, policy, added_by) values ($1, $2, $3, $4) on conflict do nothing`, [ctx.tenantId, domain, input.policy, ctx.actorId]);
      if (!r.rowCount) throw new KolesError('conflict', `@${domain} is already bound to this space`);
      await notifyTenant(tx, ctx.tenantId);
      return { domain, policy: input.policy };
    },
  }),

  'core.domain.setPolicy': def({
    description: 'Change how people with an address on a bound domain get in: off (invite only) | request (ask to join, an admin approves) | auto (join instantly).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ domain: z.string().max(260), policy: z.enum(DOMAIN_POLICIES) }),
    handler: async (ctx, input) => {
      const domain = normalizeDomain(input.domain);
      const r = (await ctx.tx.query(`select policy as was from core.tenant_domain where domain = $1 for update`, [domain])).rows[0] as { was: DomainPolicy } | undefined;
      if (!r) throw new KolesError('not_found', `@${domain} is not bound to this space`);
      await ctx.tx.query(`update core.tenant_domain set policy = $2 where domain = $1`, [domain, input.policy]);
      await notifyTenant(ctx.tx, ctx.tenantId);
      return { domain, policy: input.policy, was: r.was };
    },
  }),

  'core.domain.remove': def({
    description: 'Unbind a mail domain from this team space (requests already made stay for an admin to decide).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ domain: z.string().max(260) }),
    handler: async (ctx, input) => {
      const domain = normalizeDomain(input.domain);
      const r = (await ctx.tx.query(`delete from core.tenant_domain where domain = $1 returning policy`, [domain])).rows[0] as { policy: DomainPolicy } | undefined;
      if (!r) throw new KolesError('not_found', `@${domain} is not bound to this space`);
      await notifyTenant(ctx.tx, ctx.tenantId);
      return { domain, policy: r.policy };
    },
  }),

  // Account level: the endpoint (POST /v1/join) names the space. Anything but a verified address on a domain bound to it
  // with a policy other than `off` answers not_found — exactly as a space that does not exist.
  'core.join.request': def({
    description: 'Join a team space through your mail domain: at once when its policy is auto, otherwise a request its admins approve. Asking again adds nothing.',
    scope: 'account',
    roles: 'any',
    effect: 'admin',
    input: z.object({}),
    handler: async (ctx) => {
      const { tx } = ctx;
      const nope = new KolesError('not_found', 'no such space');
      if (ctx.actorId === SYSTEM_ACTOR_ID) throw new KolesError('forbidden', 'the system account cannot join a space');
      const me = (await tx.query(`select email, name, email_verified from core.account where id = $1`, [ctx.actorId])).rows[0] as { email: string; name: string; email_verified: boolean } | undefined;
      if (!me?.email_verified) throw nope;
      const domain = domainOf(me.email);
      const bound = (await tx.query(`select d.policy, t.slug, t.name, t.kind from core.tenant_domain d join core.tenant t on t.id = d.tenant_id where d.domain = $1`, [domain])).rows[0] as
        | { policy: DomainPolicy; slug: string; name: string; kind: string }
        | undefined;
      const space = bound ? { slug: bound.slug, name: bound.name } : null;
      if (ctx.role && space) return { status: 'member', ...space };
      if (!bound || !space || bound.policy === 'off' || bound.kind !== 'team') throw nope;
      const w = writerOf(ctx);
      const prev = (await tx.query(`select id, status from core.join_request where account_id = $1 for update`, [ctx.actorId])).rows[0] as { id: string; status: JoinRequestData['status'] } | undefined;
      if (bound.policy === 'auto') {
        await tx.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'member')`, [ctx.tenantId, ctx.actorId]);
        await memberChanged(ctx, ctx.actorId, 'member', null);
        if (prev?.status === 'pending') {
          // Asked while the policy was "ask to join", now it lets everyone in: the request is done, the admins' items go.
          await tx.query(`update core.join_request set status = 'approved', decided_at = now() where id = $1`, [prev.id]);
          await writeRequest(w, (await requestRow(tx, prev.id))!, space.name);
        }
        await notifyTenant(tx, ctx.tenantId);
        return { status: 'member', ...space };
      }
      // Waiting or declined: asking again adds nothing (no second request, no second notification).
      if (prev && prev.status !== 'approved') return { status: prev.status, id: prev.id, ...space };
      const id = prev?.id ?? randomUUID();
      if (prev) {
        // Approved once, then left or removed: a new request in the same row.
        await tx.query(`update core.join_request set status = 'pending', email = $2, domain = $3, created_at = now(), decided_at = null, decided_by = null where id = $1`, [id, me.email, domain]);
      } else {
        await tx.query(`insert into core.join_request (id, tenant_id, account_id, email, domain) values ($1, $2, $3, $4, $5)`, [id, ctx.tenantId, ctx.actorId, me.email.toLowerCase(), domain]);
      }
      await writeRequest(w, (await requestRow(tx, id))!, space.name);
      await notifyAsCore(w, {
        recipients: await managersOf(tx),
        kind: 'core.join_request',
        section: 'requests',
        subjectId: id,
        title: 'asks to join',
        preview: `${me.name || me.email} wants to join ${space.name} through the @${domain} domain.`,
        dedupKey: `join:${id}`,
      });
      return { status: 'pending', id, ...space };
    },
  }),

  'core.join.approve': def({
    description: 'Approve a request to join this space: the person becomes a member (and hears about it).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const w = writerOf(ctx);
      const r = await requestRow(tx, input.id);
      if (!r) throw new KolesError('not_found', 'no such join request');
      if (r.status !== 'pending') throw new KolesError('conflict', `this request was ${r.status} already`);
      const t = (await tx.query(`select name, slug from core.tenant where id = $1`, [ctx.tenantId])).rows[0] as { name: string; slug: string };
      if ((await tx.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'member') on conflict do nothing`, [ctx.tenantId, r.account_id])).rowCount) {
        await memberChanged(ctx, r.account_id, 'member', null);
      }
      await tx.query(`update core.join_request set status = 'approved', decided_at = now(), decided_by = $2 where id = $1`, [r.id, ctx.actorId]);
      await writeRequest(w, (await requestRow(tx, r.id))!, t.name);
      await notifyTenant(tx, ctx.tenantId);
      await notifyAsCore(w, {
        recipients: [r.account_id],
        kind: 'core.join_approved',
        section: 'requests',
        subjectId: r.id,
        title: 'approved your request',
        preview: `You’re a member of ${t.name} now.`,
        dedupKey: `join:${r.id}:approved`,
      });
      const admin = (await tx.query(`select name, email from core.account where id = $1`, [ctx.actorId])).rows[0] as { name: string; email: string };
      const k = ctx.kernel;
      ctx.after(async () => {
        const link = `${k.publicUrl}${spacePathOf(t.slug)}`;
        await k.mailer.send({
          to: r.email,
          subject: `You’re in ${t.name} on Koles`,
          text: `${admin.name || admin.email} approved your request to join “${t.name}”.\n\nOpen it: ${link}`,
          html: `<p>${escapeHtml(admin.name || admin.email)} approved your request to join <b>${escapeHtml(t.name)}</b>.</p><p><a href="${link}">Open ${escapeHtml(t.name)}</a></p>`,
        }).catch((e: unknown) => console.error('[mail] an approval was not sent:', (e as Error).message)); // the inbox says it too
      });
      return { id: r.id, accountId: r.account_id, status: 'approved' };
    },
  }),

  'core.join.decline': def({
    description: 'Decline a request to join this space (the person is not told; undo brings the request back).',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const r = await requestRow(tx, input.id);
      if (!r) throw new KolesError('not_found', 'no such join request');
      if (r.status !== 'pending') throw new KolesError('conflict', `this request was ${r.status} already`);
      const t = (await tx.query(`select name from core.tenant where id = $1`, [ctx.tenantId])).rows[0] as { name: string };
      await tx.query(`update core.join_request set status = 'declined', decided_at = now(), decided_by = $2 where id = $1`, [r.id, ctx.actorId]);
      await writeRequest(writerOf(ctx), (await requestRow(tx, r.id))!, t.name);
      return { id: r.id, status: 'declined' };
    },
  }),

  // The inverse of approve and decline (the undo of either, CORE_ENTITIES.join_request): the request waits again; an
  // approved person leaves the space again (never an owner).
  'core.join.reopen': def({
    description: 'Bring a decided join request back to waiting (the undo of approve / decline); an approved person is taken back out of the space.',
    scope: 'space',
    roles: MANAGERS,
    effect: 'admin',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, input) => {
      const { tx } = ctx;
      const r = await requestRow(tx, input.id);
      if (!r) throw new KolesError('not_found', 'no such join request');
      if (r.status === 'pending') return { id: r.id, status: 'pending', changed: false };
      const t = (await tx.query(`select name from core.tenant where id = $1`, [ctx.tenantId])).rows[0] as { name: string };
      if (r.status === 'approved') {
        const gone = (await tx.query(`delete from core.membership where account_id = $1 and role <> 'owner' returning role`, [r.account_id])).rows[0] as { role: Role } | undefined;
        if (gone) await memberChanged(ctx, r.account_id, null, gone.role);
        await notifyTenant(tx, ctx.tenantId);
      }
      await tx.query(`update core.join_request set status = 'pending', decided_at = null, decided_by = null where id = $1`, [r.id]);
      await writeRequest(writerOf(ctx), (await requestRow(tx, r.id))!, t.name);
      return { id: r.id, status: 'pending', changed: true };
    },
  }),
};


async function spaceRef(tx: Tx, tenantId: string) {
  return (await tx.query(`select slug, name, kind from core.tenant where id = $1`, [tenantId])).rows[0] as { slug: string; name: string; kind: string };
}

/* ------------------------------------------------------------------ reads */

export interface SpaceRef {
  id: string;
  slug: string;
  name: string;
  kind: 'personal' | 'team';
  role: Role;
}

export interface PendingInvite {
  id: string;
  space: { name: string; slug: string };
  role: Role;
  invitedBy: string;
  expiresAt: string;
}

async function system<T>(k: Kernel, fn: (tx: Tx) => Promise<T>) {
  return k.db.systemTx(fn);
}

/** Every space of an account with its role (personal first). */
export function spacesOf(k: Kernel, accountId: string): Promise<SpaceRef[]> {
  return system(k, async (tx) =>
    (
      await tx.query(
        `select t.id, t.slug, t.name, t.kind, m.role from core.membership m join core.tenant t on t.id = m.tenant_id
         where m.account_id = $1 order by t.kind = 'personal' desc, t.name`,
        [accountId],
      )
    ).rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, kind: r.kind, role: r.role })),
  );
}

/** Invites waiting for an address (valid, not accepted, not revoked). */
export function pendingInvitesFor(k: Kernel, email: string): Promise<PendingInvite[]> {
  return system(k, async (tx) =>
    (
      await tx.query(
        `select i.id, i.role, i.expires_at, t.name, t.slug, a.name as inviter from core.invite i
         join core.tenant t on t.id = i.tenant_id join core.account a on a.id = i.invited_by
         where lower(i.email) = lower($1) and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
         order by i.created_at`,
        [email],
      )
    ).rows.map((r) => ({ id: r.id, role: r.role, space: { name: r.name, slug: r.slug }, invitedBy: r.inviter, expiresAt: new Date(r.expires_at).toISOString() })),
  );
}

/** A team space bound to the account's mail domain ("your colleagues are already on Koles", grill S8). */
export interface DomainSpace {
  id: string;
  slug: string;
  name: string;
  /** How many people are in it. */
  members: number;
  policy: Exclude<DomainPolicy, 'off'>;
  domain: string;
  /** The account is in it already. */
  member: boolean;
  /** The account's request to it: waiting, declined — or none. */
  request: 'pending' | 'declined' | null;
}

/**
 * The team spaces a verified address may join by its domain (policy other than `off`), by name. Nothing for an unverified
 * address or a public mail domain (never bound). The only way a space shows itself to someone outside it.
 */
export function domainSpacesFor(k: Kernel, accountId: string, email: string): Promise<DomainSpace[]> {
  const domain = domainOf(email);
  if (!domain || isPublicDomain(email)) return Promise.resolve([]);
  return system(k, async (tx) =>
    (
      await tx.query(
        `select t.id, t.slug, t.name, d.policy,
           (select count(*) from core.membership m where m.tenant_id = t.id)::int as members,
           exists (select 1 from core.membership m where m.tenant_id = t.id and m.account_id = $2) as member,
           (select r.status from core.join_request r where r.tenant_id = t.id and r.account_id = $2) as request
         from core.tenant_domain d join core.tenant t on t.id = d.tenant_id
         where d.domain = $1 and d.policy <> 'off' and t.kind = 'team' order by t.name, t.slug`,
        [domain, accountId],
      )
    ).rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      members: r.members,
      policy: r.policy,
      domain,
      member: r.member,
      request: r.request === 'pending' || r.request === 'declined' ? r.request : null,
    })),
  );
}

/** Invite behind a link: which space, for which address, and whether it is still usable. */
export function inviteByToken(k: Kernel, token: string) {
  return system(k, async (tx) => {
    const r = (
      await tx.query(
        `select i.id, i.tenant_id, i.email, i.role, i.expires_at, i.accepted_at, i.revoked_at, t.name, t.slug, a.name as inviter
         from core.invite i join core.tenant t on t.id = i.tenant_id join core.account a on a.id = i.invited_by where i.token_hash = $1`,
        [hashToken(token)],
      )
    ).rows[0];
    if (!r) return null;
    const status = r.revoked_at ? 'revoked' : r.accepted_at ? 'accepted' : new Date(r.expires_at).getTime() < Date.now() ? 'expired' : 'pending';
    return { id: r.id as string, tenantId: r.tenant_id as string, email: r.email as string, role: r.role as Role, space: { name: r.name as string, slug: r.slug as string }, invitedBy: r.inviter as string, status };
  });
}

/** The space an invite id belongs to (accepting from the home screen). */
export function inviteTenant(k: Kernel, id: string) {
  return system(k, async (tx) => ((await tx.query(`select tenant_id from core.invite where id = $1`, [id])).rows[0]?.tenant_id as string | undefined) ?? null);
}

export function tenantBySlug(k: Kernel, slug: string) {
  return system(k, async (tx) => (await tx.query(`select id, slug, name, kind from core.tenant where slug = $1`, [slug])).rows[0] as { id: string; slug: string; name: string; kind: string } | undefined);
}

/**
 * First sign-in of an address (ADR 0012 §3, grill S3): a personal space is created at once only for a verified
 * address on a public mail domain with no invites waiting. Otherwise the app shows the invites or the choice.
 */
export async function onAccountCreated(k: Kernel, account: { id: string; email: string; emailVerified: boolean }) {
  if (!account.emailVerified || !isPublicDomain(account.email)) return null;
  if ((await pendingInvitesFor(k, account.email)).length) return null;
  if ((await spacesOf(k, account.id)).some((s) => s.kind === 'personal')) return null;
  const r = await k.execute({ tenantId: randomUUID(), actorId: account.id, source: 'system', command: 'core.space.create', input: { name: 'Personal', kind: 'personal' } });
  return r.result as { id: string; slug: string };
}
