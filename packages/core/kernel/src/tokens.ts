/**
 * Personal API tokens (ADR 0023): `koles_pat_<43 base64url characters>_<CRC32>` — one person in one space, for `/mcp` and
 * the file links it gives out. The token is shown once and kept as a SHA-256; the bus sees only that hash, so neither the
 * audit nor the log of results ever holds the token. What it may do is decided on every call: the role its person has now
 * ∩ its scopes ∩ the space's policy. A guest has no tokens, and one who becomes a guest loses theirs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { SCOPES, type Scope } from './grant.ts';
import { KolesError, type Kernel } from './kernel.ts';
import type { Role } from './manifest.ts';
import { hasControls, type CoreCommandDef } from './spaces.ts';

const PREFIX = 'koles_pat_';
const SHAPE = /^koles_pat_([A-Za-z0-9_-]{43})_([0-9a-z]{6})$/;
export const TOKEN_DAYS = 30;
export const TOKEN_DAYS_MAX = 365;
/** Live tokens of one person in one space. */
export const TOKENS_PER_PERSON = 20;
/** A new token needs a sign-in proof this fresh: a stolen session must not turn into months of access. */
export const TOKEN_PROOF_MS = 24 * 3_600_000;
/** `last_used_at` is written at most this often. */
const USED_EVERY = '1 minute';

/** The checksum lets a scanner tell a token from noise, and lets us refuse a mistyped one without asking the database. */
export const checksum = (secret: string) => (crc32(secret) % 36 ** 6).toString(36).padStart(6, '0');

export function newToken(): string {
  const secret = randomBytes(32).toString('base64url');
  return `${PREFIX}${secret}_${checksum(secret)}`;
}
export function isToken(v: string): boolean {
  const m = SHAPE.exec(v);
  return !!m && checksum(m[1]!) === m[2];
}
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/* ------------------------------------------------------------------ policy */

export interface ApiPolicy {
  enabled: boolean;
  /** No token of the space works longer than this after it was made. */
  maxDays: number;
  maxScopes: Scope[];
}
const DEFAULT_POLICY: ApiPolicy = { enabled: true, maxDays: 90, maxScopes: [...SCOPES] };

export async function policyIn(tx: Tx): Promise<ApiPolicy> {
  await as(tx, CORE_ROLE);
  const r = (await tx.query(`select enabled, max_days as "maxDays", max_scopes as "maxScopes" from core.api_policy`)).rows[0] as ApiPolicy | undefined;
  return r ?? DEFAULT_POLICY;
}

/* ------------------------------------------------------------------ commands */

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const PEOPLE: readonly Role[] = ['owner', 'admin', 'member'];
const Scopes = z.array(z.enum(SCOPES)).min(1).max(SCOPES.length);
/** What a person asks for (`POST /v1/tokens`). */
export const TokenRequest = z.object({
  name: z.string().trim().min(1).max(80).refine((s) => !hasControls(s), 'a name is one line of plain text'),
  days: z.number().int().min(1).max(TOKEN_DAYS_MAX).default(TOKEN_DAYS),
  scopes: Scopes.default(['read', 'write']),
  /** Only these modules; absent — all its person reaches. */
  modules: z.array(z.string().max(64)).min(1).max(100).nullable().default(null),
});

/** Run by their endpoints only: a token never makes tokens, and the plain token never reaches the bus. */
export const TOKEN_COMMANDS: Record<string, CoreCommandDef> = {
  'core.token.create': def({
    description: 'Create a personal API token.',
    scope: 'space',
    roles: PEOPLE,
    effect: 'admin',
    token: false,
    input: TokenRequest.extend({ id: z.uuid(), hash: z.string().regex(/^[0-9a-f]{64}$/), hint: z.string().max(8) }),
    audit: ({ hash: _hash, ...rest }) => rest,
    handler: async (ctx, i) => {
      const { tx, kernel: k } = ctx;
      const scopes = SCOPES.filter((s) => s === 'read' || i.scopes.includes(s));
      const policy = await policyIn(tx);
      if (!policy.enabled) throw new KolesError('forbidden', 'API access is turned off in this space');
      if (i.days > policy.maxDays) throw new KolesError('bad_input', `in this space a token lasts at most ${policy.maxDays} days`);
      const over = scopes.filter((s) => !policy.maxScopes.includes(s));
      if (over.length) throw new KolesError('forbidden', `this space does not allow tokens to: ${over.join(', ')}`);
      const enabled = await k.enabledModules(tx);
      if (i.modules?.some((m) => !enabled.has(m))) throw new KolesError('bad_input', 'a token is limited to modules of this space');
      await as(tx, CORE_ROLE);
      await tx.query(`select pg_advisory_xact_lock(hashtext('core.token'), hashtext($1))`, [`${ctx.tenantId}:${ctx.actorId}`]);
      const live = Number((await tx.query(`select count(*) as n from core.api_token where account_id = $1 and revoked_at is null and expires_at > now()`, [ctx.actorId])).rows[0].n);
      if (live >= TOKENS_PER_PERSON) throw new KolesError('conflict', `you have ${TOKENS_PER_PERSON} active tokens in this space: revoke one first`);
      const row = (
        await tx.query(
          `insert into core.api_token (id, tenant_id, account_id, name, token_hash, hint, scopes, modules, expires_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(days => $9)) returning id, expires_at as "expiresAt"`,
          [i.id, ctx.tenantId, ctx.actorId, i.name, i.hash, i.hint, scopes, i.modules, i.days],
        )
      ).rows[0] as { id: string; expiresAt: Date };
      const who = (await tx.query(`select a.email, t.name from core.account a, core.tenant t where a.id = $1 and t.id = $2`, [ctx.actorId, ctx.tenantId])).rows[0] as { email: string; name: string };
      ctx.after(async () => {
        const text = `A new API token "${i.name}" was created for your account in ${who.name}. It can ${scopes.join(', ')} until ${row.expiresAt.toISOString().slice(0, 10)}.\n\nIf this was not you, revoke it in the settings and sign out of your devices:\n${k.publicUrl}/`;
        // the token exists either way; its person must still get to see it
        await k.mailer.send({ to: who.email, subject: 'A new API token for your Koles account', text }).catch((e: unknown) => console.error('[mail] the notice about a new token was not sent:', (e as Error).message));
      });
      return { id: row.id, name: i.name, scopes, modules: i.modules, expiresAt: row.expiresAt.toISOString() };
    },
  }),

  'core.token.revoke': def({
    description: 'Revoke an API token: your own, or anyone’s as an owner or admin.',
    scope: 'space',
    roles: ['owner', 'admin', 'member', 'guest'],
    effect: 'admin',
    token: false,
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      const all = ctx.role === 'owner' || ctx.role === 'admin';
      const r = await ctx.tx.query(`update core.api_token set revoked_at = now(), revoked_by = $2 where id = $1 and revoked_at is null and ($3 or account_id = $2)`, [i.id, ctx.actorId, all]);
      if (!r.rowCount) throw new KolesError('not_found', 'token not found');
      return { id: i.id };
    },
  }),

  'core.apiPolicy.set': def({
    description: 'What this space allows API tokens.',
    scope: 'space',
    roles: ['owner', 'admin'],
    effect: 'admin',
    token: false,
    input: z.object({ enabled: z.boolean().optional(), maxDays: z.number().int().min(1).max(TOKEN_DAYS_MAX).optional(), maxScopes: Scopes.optional() }),
    handler: async (ctx, i) => {
      const p = { ...(await policyIn(ctx.tx)), ...(i.enabled !== undefined && { enabled: i.enabled }), ...(i.maxDays !== undefined && { maxDays: i.maxDays }) };
      if (i.maxScopes) p.maxScopes = SCOPES.filter((s) => s === 'read' || i.maxScopes!.includes(s));
      await ctx.tx.query(
        `insert into core.api_policy (tenant_id, enabled, max_days, max_scopes, changed_by) values ($1, $2, $3, $4, $5)
         on conflict (tenant_id) do update set enabled = excluded.enabled, max_days = excluded.max_days, max_scopes = excluded.max_scopes, changed_by = excluded.changed_by, changed_at = now()`,
        [ctx.tenantId, p.enabled, p.maxDays, p.maxScopes, ctx.actorId],
      );
      return p;
    },
  }),
};

/* ------------------------------------------------------------------ reading */

export interface TokenRow {
  id: string;
  name: string;
  hint: string;
  scopes: Scope[];
  modules: string[] | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  accountId: string;
  accountName: string;
}

/** Live tokens: the caller's own, or — `all`, for owners and admins — everyone's in the space. */
export async function listTokens(k: Kernel, tenantId: string, actorId: string, all = false): Promise<TokenRow[]> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    const role = await k.roleOf(tx, actorId);
    if (all && role !== 'owner' && role !== 'admin') throw new KolesError('forbidden', 'only an owner or admin may do this');
    const { maxDays } = await policyIn(tx);
    return (
      await tx.query(
        `select t.id, t.name, t.hint, t.scopes, t.modules, t.created_at as "createdAt", least(t.expires_at, t.created_at + make_interval(days => $3)) as "expiresAt",
                t.last_used_at as "lastUsedAt", t.account_id as "accountId", a.name as "accountName"
         from core.api_token t join core.account a on a.id = t.account_id
         where t.revoked_at is null and least(t.expires_at, t.created_at + make_interval(days => $3)) > now() and ($2 or t.account_id = $1)
         order by t.created_at desc, t.id`,
        [actorId, all, maxDays],
      )
    ).rows as TokenRow[];
  });
}

export const apiPolicyOf = (k: Kernel, tenantId: string, actorId: string): Promise<ApiPolicy> => k.db.tx(tenantId, actorId, policyIn);

/* ------------------------------------------------------------------ a request with a token */

/** Who calls: everything about the caller comes from the token, never from the request. */
export interface TokenCaller {
  tokenId: string;
  tenantId: string;
  actorId: string;
  role: Role;
  /** The token's scopes the space still allows. */
  scopes: Scope[];
  modules: string[] | null;
  expiresAt: string;
  /** Present — an application its person connected (ADR 0024), `tokenId` is the grant; absent — a personal token. */
  oauth?: { client: string; resource: string };
}

/** The token's caller now, or null: mistyped, unknown, revoked, expired, its person gone or a guest, API access off — alike. */
export async function authenticate(k: Kernel, token: string): Promise<TokenCaller | null> {
  if (!isToken(token)) return null;
  const hash = tokenHash(token);
  const t = await k.db.systemTx(
    async (tx) =>
      (await tx.query(`select id, tenant_id as "tenantId", account_id as "actorId" from core.api_token where token_hash = $1 and revoked_at is null and expires_at > now()`, [hash])).rows[0] as
        | { id: string; tenantId: string; actorId: string }
        | undefined,
  );
  return t ? callerOf(k, t.tenantId, t.actorId, t.id) : null;
}

/**
 * The same check by the id of the token or of an application's grant: a file link outlives the request that gave it, not the
 * token. An application's own scopes and expiry go through the same policy.
 */
export async function callerOf(k: Kernel, tenantId: string, actorId: string, tokenId: string): Promise<TokenCaller | null> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    const role = await k.roleOf(tx, actorId);
    const policy = await policyIn(tx);
    if (!role || role === 'guest' || !policy.enabled) return null;
    const over = `least(expires_at, created_at + make_interval(days => $3))`;
    const find = async (table: 'api_token' | 'oauth_grant', cols: string) =>
      (await tx.query(`select scopes, ${over} as "expiresAt", ${cols} from core.${table} where id = $1 and account_id = $2 and revoked_at is null and ${over} > now()`, [tokenId, actorId, policy.maxDays])).rows[0] as
        | { scopes: Scope[]; expiresAt: Date; modules: string[] | null; client?: string; resource?: string }
        | undefined;
    let table: 'api_token' | 'oauth_grant' = 'api_token';
    let r = await find(table, 'modules');
    if (!r) r = await find((table = 'oauth_grant'), 'null as modules, client_name as client, resource');
    if (!r) return null;
    await tx.query(`update core.${table} set last_used_at = now() where id = $1 and (last_used_at is null or last_used_at < now() - interval '${USED_EVERY}')`, [tokenId]);
    return {
      tokenId,
      tenantId,
      actorId,
      role,
      scopes: r.scopes.filter((s) => policy.maxScopes.includes(s)),
      modules: r.modules,
      expiresAt: r.expiresAt.toISOString(),
      ...(table === 'oauth_grant' && { oauth: { client: r.client!, resource: r.resource! } }),
    };
  });
}
