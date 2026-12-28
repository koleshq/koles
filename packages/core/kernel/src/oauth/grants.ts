/**
 * What a person allowed an application (ADR 0024): one person, one space, some scopes, one address (`/mcp`). The grant is the
 * unit of everything — its id is the `tokenId` of every call, revoking it stops its access tokens at once, and the space's
 * policy, the person's role and their leaving act on it as on a personal token. Codes, access and refresh tokens are kept as
 * SHA-256 only, and none of them ever reaches the bus.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from '../db.ts';
import { SCOPES, type Scope } from '../grant.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import type { CoreCommandDef } from '../spaces.ts';
import { callerOf, checksum, policyIn, tokenHash, type TokenCaller } from '../tokens.ts';
import { OAuthError } from './clients.ts';

export const CODE_TTL_S = 60;
export const ACCESS_TTL_S = 30 * 60;
/** A refresh token not used for this long is over; each use gives a new one. */
export const REFRESH_TTL_S = 30 * 86_400;
/** Two requests with one refresh token this close are one client that lost the answer, not a thief. */
export const REUSE_LEEWAY_S = 10;
/** Live grants of one person in one space. */
export const GRANTS_PER_PERSON = 50;
/** What ended stays this long: the journal of calls names it. */
const ENDED_KEEP_DAYS = 30;

type Kind = 'code' | 'access' | 'refresh';
const PREFIX: Record<Kind, string> = { code: 'koles_ac_', access: 'koles_at_', refresh: 'koles_rt_' };
const SHAPE = /^koles_(ac|at|rt)_([A-Za-z0-9_-]{43})_([0-9a-z]{6})$/;

export function newSecret(kind: Kind): string {
  const secret = randomBytes(32).toString('base64url');
  return `${PREFIX[kind]}${secret}_${checksum(secret)}`;
}
export function isSecret(kind: Kind, v: string): boolean {
  const m = SHAPE.exec(v);
  return !!m && v.startsWith(PREFIX[kind]) && checksum(m[2]!) === m[3];
}

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
export const isChallenge = (v: string) => CHALLENGE.test(v);
/** PKCE, S256 only. */
export function verifies(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier) || !CHALLENGE.test(challenge)) return false;
  return timingSafeEqual(createHash('sha256').update(verifier).digest(), Buffer.from(challenge, 'base64url'));
}

/* ------------------------------------------------------------------ commands */

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

/** Run by their endpoints only, like the commands of personal tokens. */
export const OAUTH_COMMANDS: Record<string, CoreCommandDef> = {
  'core.oauth.grant': def({
    description: 'Let an application act for you in this space.',
    scope: 'space',
    roles: ['owner', 'admin', 'member'],
    effect: 'admin',
    token: false,
    input: z.object({
      id: z.uuid(),
      clientId: z.string().max(1000),
      clientName: z.string().max(80),
      /** Where the code goes, for the letter. */
      target: z.string().max(300),
      scopes: z.array(z.enum(SCOPES)).min(1).max(SCOPES.length),
      resource: z.string().max(1000),
      redirectUri: z.string().max(1000),
      challenge: z.string().regex(CHALLENGE),
      codeHash: Hash,
      /** No letter: the demo account has nobody to read it. */
      quiet: z.boolean().default(false),
    }),
    audit: ({ codeHash: _h, challenge: _c, ...rest }) => rest,
    handler: async (ctx, i) => {
      const { tx, kernel: k } = ctx;
      const scopes = SCOPES.filter((s) => s === 'read' || i.scopes.includes(s));
      const policy = await policyIn(tx);
      if (!policy.enabled) throw new KolesError('forbidden', 'API access is turned off in this space');
      const over = scopes.filter((s) => !policy.maxScopes.includes(s));
      if (over.length) throw new KolesError('forbidden', `this space does not allow applications to: ${over.join(', ')}`);
      await as(tx, CORE_ROLE);
      await tx.query(`select pg_advisory_xact_lock(hashtext('core.oauth'), hashtext($1))`, [`${ctx.tenantId}:${ctx.actorId}`]);
      const live = Number((await tx.query(`select count(*) as n from core.oauth_grant where account_id = $1 and activated_at is not null and revoked_at is null and expires_at > now()`, [ctx.actorId])).rows[0].n);
      if (live >= GRANTS_PER_PERSON) throw new KolesError('conflict', `you have ${GRANTS_PER_PERSON} connected applications in this space: disconnect one first`);
      const { expiresAt } = (
        await tx.query(
          `insert into core.oauth_grant (id, tenant_id, account_id, client_id, client_name, scopes, resource, expires_at)
           values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8)) returning expires_at as "expiresAt"`,
          [i.id, ctx.tenantId, ctx.actorId, i.clientId, i.clientName, scopes, i.resource, policy.maxDays],
        )
      ).rows[0] as { expiresAt: Date };
      await tx.query(`insert into core.oauth_token (hash, tenant_id, grant_id, kind, expires_at, redirect_uri, challenge) values ($1, $2, $3, 'code', now() + make_interval(secs => $4), $5, $6)`, [
        i.codeHash,
        ctx.tenantId,
        i.id,
        CODE_TTL_S,
        i.redirectUri,
        i.challenge,
      ]);
      if (!i.quiet) {
        const who = (await tx.query(`select a.email, t.name from core.account a, core.tenant t where a.id = $1 and t.id = $2`, [ctx.actorId, ctx.tenantId])).rows[0] as { email: string; name: string };
        ctx.after(async () => {
          const text = `The application "${i.clientName}" (${i.target}) was connected to your account in ${who.name}. It can ${scopes.join(', ')} until ${expiresAt.toISOString().slice(0, 10)}.\n\nIf this was not you, disconnect it in the settings and sign out of your devices:\n${k.publicUrl}/`;
          await k.mailer.send({ to: who.email, subject: 'An application was connected to your Koles account', text }).catch((e: unknown) => console.error('[mail] the notice about a connected application was not sent:', (e as Error).message));
        });
      }
      return { id: i.id, scopes, expiresAt: expiresAt.toISOString() };
    },
  }),

  'core.oauth.revoke': def({
    description: 'Disconnect an application: your own, or anyone’s as an owner or admin.',
    scope: 'space',
    roles: ['owner', 'admin', 'member', 'guest'],
    effect: 'admin',
    token: false,
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      const all = ctx.role === 'owner' || ctx.role === 'admin';
      if (!(await end(ctx.tx, i.id, ctx.actorId, all ? null : ctx.actorId))) throw new KolesError('not_found', 'application not found');
      return { id: i.id };
    },
  }),
};

/** Ends a grant and forgets its tokens; false — there was nothing to end. */
async function end(tx: Tx, grantId: string, by: string | null, owner: string | null = null): Promise<boolean> {
  const r = await tx.query(`update core.oauth_grant set revoked_at = now(), revoked_by = $2 where id = $1 and revoked_at is null and ($3::uuid is null or account_id = $3)`, [grantId, by, owner]);
  if (r.rowCount) await tx.query(`delete from core.oauth_token where grant_id = $1`, [grantId]);
  return !!r.rowCount;
}

/* ------------------------------------------------------------------ tokens */

export interface TokenPair {
  access: string;
  refresh: string;
  expiresIn: number;
  scopes: Scope[];
}

/** Where a secret belongs, by its hash alone; expired ones too — the caller decides what that means. */
const find = (k: Kernel, hash: string, kind: Kind) =>
  k.db.systemTx(
    async (tx) =>
      (
        await tx.query(
          `select t.tenant_id as "tenantId", t.grant_id as "grantId", g.account_id as "accountId", t.expires_at > now() as live
           from core.oauth_token t join core.oauth_grant g on g.id = t.grant_id where t.hash = $1 and t.kind = $2`,
          [hash, kind],
        )
      ).rows[0] as { tenantId: string; grantId: string; accountId: string; live: boolean } | undefined,
  );

interface GrantRow {
  clientId: string;
  scopes: Scope[];
  resource: string;
  /** Seconds the grant has left under the policy of its space. */
  left: number;
}

/** The grant, locked: exchanges of one grant go one after another. Null — over, revoked, its person gone or a guest. */
async function hold(k: Kernel, tx: Tx, id: string, accountId: string): Promise<{ grant: GrantRow; scopes: Scope[] } | null> {
  const role = await k.roleOf(tx, accountId);
  const policy = await policyIn(tx);
  const grant = (
    await tx.query(
      `select client_id as "clientId", scopes, resource, floor(extract(epoch from least(expires_at, created_at + make_interval(days => $2)) - now()))::int as left
       from core.oauth_grant where id = $1 and revoked_at is null for update`,
      [id, policy.maxDays],
    )
  ).rows[0] as GrantRow | undefined;
  if (!grant || grant.left <= 0 || !role || role === 'guest' || !policy.enabled) return null;
  return { grant, scopes: grant.scopes.filter((s) => policy.maxScopes.includes(s)) };
}

async function issue(tx: Tx, tenantId: string, grantId: string, h: { grant: GrantRow; scopes: Scope[] }): Promise<TokenPair> {
  const access = newSecret('access');
  const refresh = newSecret('refresh');
  const expiresIn = Math.min(ACCESS_TTL_S, h.grant.left);
  await tx.query(
    `insert into core.oauth_token (hash, tenant_id, grant_id, kind, expires_at)
     values ($1, $3, $4, 'access', now() + make_interval(secs => $5)), ($2, $3, $4, 'refresh', now() + make_interval(secs => $6))`,
    [tokenHash(access), tokenHash(refresh), tenantId, grantId, expiresIn, Math.min(REFRESH_TTL_S, h.grant.left)],
  );
  return { access, refresh, expiresIn, scopes: h.scopes };
}

const invalidGrant = () => new OAuthError('invalid_grant', 'this code or token does not work: it is wrong, used, over or revoked');
const foreignResource = () => new OAuthError('invalid_target', 'this server gives tokens for its own /mcp only');

/** Runs in the grant's space; what `fn` returns as an error is thrown only after its changes (a revocation) are kept. */
async function inGrant(k: Kernel, at: { tenantId: string; accountId: string }, fn: (tx: Tx) => Promise<TokenPair | OAuthError>): Promise<TokenPair> {
  const r = await k.db.tx(at.tenantId, at.accountId, fn);
  if (r instanceof OAuthError) throw r;
  return r;
}

export async function exchangeCode(k: Kernel, i: { code: string; clientId: string; redirectUri?: string; verifier: string; resource: string }): Promise<TokenPair> {
  const hash = tokenHash(i.code);
  const at = isSecret('code', i.code) ? await find(k, hash, 'code') : undefined;
  if (!at) throw invalidGrant();
  return inGrant(k, at, async (tx) => {
    const h = await hold(k, tx, at.grantId, at.accountId);
    if (!h || h.grant.clientId !== i.clientId) return invalidGrant();
    const code = (await tx.query(`select redirect_uri as "redirectUri", challenge, used_at is not null as used, expires_at > now() as live from core.oauth_token where hash = $1`, [hash])).rows[0] as
      | { redirectUri: string; challenge: string; used: boolean; live: boolean }
      | undefined;
    if (!code) return invalidGrant();
    if (code.used) {
      // seen twice: one of the two is not the application (RFC 6749 §4.1.2)
      await end(tx, at.grantId, null);
      return invalidGrant();
    }
    if (!code.live || (i.redirectUri !== undefined && i.redirectUri !== code.redirectUri) || !verifies(i.verifier, code.challenge)) return invalidGrant();
    if (h.grant.resource !== i.resource) return foreignResource();
    await tx.query(`update core.oauth_token set used_at = now() where hash = $1`, [hash]);
    await tx.query(`update core.oauth_grant set activated_at = now() where id = $1`, [at.grantId]);
    return issue(tx, at.tenantId, at.grantId, h);
  });
}

export async function refreshTokens(k: Kernel, i: { refresh: string; clientId: string; resource: string }): Promise<TokenPair> {
  const hash = tokenHash(i.refresh);
  const at = isSecret('refresh', i.refresh) ? await find(k, hash, 'refresh') : undefined;
  if (!at) throw invalidGrant();
  return inGrant(k, at, async (tx) => {
    const h = await hold(k, tx, at.grantId, at.accountId);
    if (!h || h.grant.clientId !== i.clientId) return invalidGrant();
    const t = (await tx.query(`select used_at is not null and used_at < now() - make_interval(secs => $2) as reused, expires_at > now() as live from core.oauth_token where hash = $1`, [hash, REUSE_LEEWAY_S])).rows[0] as
      | { reused: boolean; live: boolean }
      | undefined;
    if (!t?.live) return invalidGrant();
    if (t.reused) {
      await end(tx, at.grantId, null);
      return invalidGrant();
    }
    if (h.grant.resource !== i.resource) return foreignResource();
    await tx.query(`update core.oauth_token set used_at = coalesce(used_at, now()) where hash = $1`, [hash]);
    return issue(tx, at.tenantId, at.grantId, h);
  });
}

/** RFC 7009: any token of a grant ends all of it. Says nothing about a token that is not there. */
export async function revokeToken(k: Kernel, token: string, clientId?: string): Promise<void> {
  const kind = (['access', 'refresh'] as const).find((x) => isSecret(x, token));
  const at = kind && (await find(k, tokenHash(token), kind));
  if (!at) return;
  await k.db.tx(at.tenantId, at.accountId, async (tx) => {
    await as(tx, CORE_ROLE);
    const g = (await tx.query(`select client_id as "clientId" from core.oauth_grant where id = $1 for update`, [at.grantId])).rows[0] as { clientId: string } | undefined;
    if (g && (clientId === undefined || g.clientId === clientId)) await end(tx, at.grantId, null);
  });
}

/**
 * The caller behind an access token. `expired` — it was ours and its time is over: an ordinary event every half an hour,
 * not a guess. The grant's address is compared with ours on every call: a database moved to another address opens nothing.
 */
export async function authenticateAccess(k: Kernel, token: string, resource: string): Promise<TokenCaller | 'expired' | null> {
  if (!isSecret('access', token)) return null;
  const at = await find(k, tokenHash(token), 'access');
  if (!at) return null;
  if (!at.live) return 'expired';
  const who = await callerOf(k, at.tenantId, at.accountId, at.grantId);
  return who?.oauth?.resource === resource ? who : null;
}

/* ------------------------------------------------------------------ reading */

export interface GrantView {
  id: string;
  clientId: string;
  clientName: string;
  scopes: Scope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  accountId: string;
  accountName: string;
}

/** Connected applications: the caller's own, or — `all`, for owners and admins — everyone's in the space. */
export async function listGrants(k: Kernel, tenantId: string, actorId: string, all = false): Promise<GrantView[]> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    const role = await k.roleOf(tx, actorId);
    if (all && role !== 'owner' && role !== 'admin') throw new KolesError('forbidden', 'only an owner or admin may do this');
    const { maxDays } = await policyIn(tx);
    return (
      await tx.query(
        `select g.id, g.client_id as "clientId", g.client_name as "clientName", g.scopes, g.created_at as "createdAt", least(g.expires_at, g.created_at + make_interval(days => $3)) as "expiresAt",
                g.last_used_at as "lastUsedAt", g.account_id as "accountId", a.name as "accountName"
         from core.oauth_grant g join core.account a on a.id = g.account_id
         where g.activated_at is not null and g.revoked_at is null and least(g.expires_at, g.created_at + make_interval(days => $3)) > now() and ($2 or g.account_id = $1)
         order by g.created_at desc, g.id`,
        [actorId, all, maxDays],
      )
    ).rows as GrantView[];
  });
}

/** Part of the core job `api.purge`: tokens past their time, grants nobody came for or that ended long ago, applications never allowed anywhere. */
export async function purgeOAuth(k: Kernel, now: Date, unusedDays: number): Promise<{ purged: number }> {
  const at = now.toISOString();
  return k.db.systemTx(async (tx) => {
    let purged = 0;
    for (const [sql, args] of [
      [`delete from core.oauth_token where expires_at < $1::timestamptz - interval '1 day'`, [at]],
      [
        `delete from core.oauth_grant where (activated_at is null and created_at < $1::timestamptz - interval '1 day')
            or least(expires_at, coalesce(revoked_at, expires_at)) < $1::timestamptz - make_interval(days => $2)`,
        [at, ENDED_KEEP_DAYS],
      ],
      [
        `delete from core.oauth_client c where coalesce(c.stale_at, c.created_at) < $1::timestamptz - make_interval(days => $2)
            and not exists (select 1 from core.oauth_grant g where g.client_id = c.id)`,
        [at, unusedDays],
      ],
    ] as Array<[string, unknown[]]>) purged += (await tx.query(sql, args)).rowCount ?? 0;
    return { purged };
  });
}
