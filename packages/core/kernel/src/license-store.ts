/**
 * The license this server works with (ADR 0025): where the key comes from, what it gives now, who may change it.
 *
 *   KOLES_LICENSE_KEY  →  the row of `core.license`      a key from the environment always wins, a bad one too: it is
 *                                                        reported, never quietly replaced by the stored one
 *
 * A bad key never stops the server: it works without a license and says why (the key itself is never printed). The parsed
 * key is held in memory; the row is read again after a minute, so another process of the installation (KOLES_REMOTE) learns
 * of a change within one. If the database does not answer, the last known license stays.
 *
 * Nothing here is asked by Community code: the kernel comes here only for a module whose manifest declares `license`.
 */
import { z } from 'zod';
import { as, CORE_ROLE, SYSTEM_ROLE, type Db, type Tx } from './db.ts';
import { KolesError, type Kernel } from './kernel.ts';
import {
  cleanLicenseKey,
  DAY_MS,
  graceEnd,
  LICENSE_ISSUER,
  LICENSE_KEYS,
  LicenseError,
  licenseAllows,
  licenseState,
  licenseSummary,
  verifyLicense,
  type LicenseClaims,
  type LicenseKeys,
  type LicenseProblem,
  type LicenseState,
} from './license.ts';
import type { Role } from './manifest.ts';
import type { CoreCommandContext, CoreCommandDef } from './spaces.ts';
import { SYSTEM_ACTOR_ID } from './system.ts';

/** How long the stored key is believed before it is read again. */
export const LICENSE_TTL_MS = 60_000;
export const LICENSE_REFRESH_URL = `${LICENSE_ISSUER}/v1/refresh`;
const REFRESH_TIMEOUT_MS = 5_000;
const REFRESH_MAX_BYTES = 16 * 1024;

export interface LicenseOptions {
  /** KOLES_LICENSE_KEY. */
  key?: string | null;
  /** Whom to trust; default — the keys built in. For tests: no environment variable leads here. */
  publicKeys?: LicenseKeys;
  /** KOLES_LICENSE_REFRESH=1: ask the license service once a day. Off by default: no request ever leaves. */
  refresh?: boolean;
  /** The clock, ms. */
  now?: () => number;
  fetch?: typeof fetch;
}

interface Held {
  /** As stored; stays in this file. */
  key: string | null;
  claims: LicenseClaims | null;
  problem: LicenseProblem | null;
}
const NONE: Held = { key: null, claims: null, problem: null };

/** What the license service said last: `revoked` is shown to the administrator and changes nothing else. */
export type RefreshOutcome = 'off' | 'none' | 'unreachable' | 'current' | 'revoked' | 'renewed';

export class License {
  private readonly db: Db;
  private readonly keys: LicenseKeys;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly refreshing: boolean;
  /** The key is set by KOLES_LICENSE_KEY: the stored one is not looked at and commands do not change it. */
  readonly fromEnv: boolean;
  private held: Held = NONE;
  private readAt: number | null = null;
  private loading: Promise<void> = Promise.resolve();
  private busy = 0;
  private reported: string | null = null;
  private timer: NodeJS.Timeout | undefined;
  /** The service says the subscription was revoked. */
  revoked = false;
  /** The service has a newer key, and the environment still holds the old one. */
  renewable = false;

  constructor(db: Db, opts: LicenseOptions = {}) {
    this.db = db;
    this.keys = opts.publicKeys ?? LICENSE_KEYS;
    this.now = opts.now ?? Date.now;
    this.fetch = opts.fetch ?? fetch;
    this.refreshing = opts.refresh === true;
    const key = cleanLicenseKey(opts.key ?? '');
    this.fromEnv = key !== '';
    if (this.fromEnv) this.held = this.read(key, 'KOLES_LICENSE_KEY');
  }

  state(): LicenseState {
    return licenseState(this.held.claims, this.now());
  }

  /** Whether a paid feature may write now. The only question a feature asks: never the state, never the tier. */
  canWrite(feature: string): boolean {
    return licenseAllows(this.held.claims, feature, this.now());
  }

  /** What the key says, whatever its dates; null — no valid key. */
  get claims(): LicenseClaims | null {
    return this.held.claims;
  }

  /** Why the key at hand is not accepted; null — it is, or there is none. */
  get problem(): LicenseProblem | null {
    return this.held.problem;
  }

  verify(key: string): LicenseClaims {
    const claims = verifyLicense(key, this.keys);
    if (licenseState(claims, this.now()) === 'readonly') throw new LicenseError('expired');
    return claims;
  }

  private read(key: string, where: string): Held {
    try {
      return { key, claims: verifyLicense(key, this.keys), problem: null };
    } catch (e) {
      if (!(e instanceof LicenseError)) throw e;
      // once per key: it is read again every minute
      if (this.reported !== key) console.error(`[license] the key from ${where} is not accepted, working without a license: ${e.message}`);
      this.reported = key;
      return { key, claims: null, problem: e.problem };
    }
  }

  /** Before a decision: reads the stored key when the last reading is a minute old. Never throws. Call it outside a transaction — it takes a connection. */
  async fresh(): Promise<void> {
    if (this.fromEnv) return;
    if (this.busy) return this.loading;
    if (this.readAt !== null && Math.abs(this.now() - this.readAt) < LICENSE_TTL_MS) return;
    await this.reload();
  }

  /** Reads the stored key now; one reading after another, so an older answer never replaces a newer one. */
  reload(): Promise<void> {
    if (this.fromEnv) return Promise.resolve();
    this.busy++;
    this.loading = this.loading.then(async () => {
      try {
        const key = await stored(this.db);
        if (key !== this.held.key) {
          this.held = key === null ? NONE : this.read(key, 'the database');
          this.revoked = false;
        }
        this.readAt = this.now();
      } catch (e) {
        console.error('[license] the stored key could not be read, the last known license stays:', (e as Error).message);
      } finally {
        this.busy--;
      }
    });
    return this.loading;
  }

  /**
   * Asks the license service whether the key was renewed (KOLES_LICENSE_REFRESH=1). The key is all that is sent. A new key
   * goes through the same verification, belongs to the same license, was issued later and, while the present one still gives anything, gives no less. No answer, an error or `revoked`
   * never shorten what the present key gives: neither an outage nor a break-in there can switch Pro off.
   */
  async refresh(): Promise<RefreshOutcome> {
    if (!this.refreshing) return 'off';
    await this.fresh();
    const { key, claims } = this.held;
    if (!key || !claims) return 'none';
    let answer: z.infer<typeof Answer>;
    try {
      const res = await this.fetch(LICENSE_REFRESH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
        redirect: 'error',
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      answer = Answer.parse(JSON.parse(await textOf(res)));
    } catch (e) {
      console.warn(`[license] the license service did not help, nothing changes: ${e instanceof z.ZodError || e instanceof SyntaxError ? 'an unknown answer' : (e as Error).message}`);
      return 'unreachable';
    }
    // an administrator entered another key while the service was thinking: the answer is about the old one
    if (this.held.key !== key) return 'current';
    this.revoked = answer.status === 'revoked';
    if (this.revoked) return 'revoked';
    const next = answer.key === undefined ? null : cleanLicenseKey(answer.key);
    if (!next || next === key) return 'current';
    try {
      const c = verifyLicense(next, this.keys);
      if (c.licenseId !== claims.licenseId || Date.parse(c.issuedAt) <= Date.parse(claims.issuedAt)) return 'current';
      // once the present key is over there is nothing to lose: a renewal with fewer features is still a renewal
      if (licenseState(claims, this.now()) !== 'readonly' && (graceEnd(c) < graceEnd(claims) || claims.features.some((f) => !c.features.includes(f)))) {
        console.warn('[license] the license service sent a key that gives less than the present one, the present one stays');
        return 'current';
      }
    } catch (e) {
      if (!(e instanceof LicenseError)) throw e;
      console.warn('[license] the license service sent a key that is not accepted, the present one stays');
      return 'current';
    }
    if (this.fromEnv) {
      this.renewable = true;
      return 'renewed';
    }
    // only over the key that was asked about: an administrator may have entered another one meanwhile
    await this.db.systemTx(async (tx) => {
      await as(tx, CORE_ROLE);
      await tx.query(`update core.license set key = $1, set_by = $2, set_at = now() where key = $3`, [next, SYSTEM_ACTOR_ID, key]);
    });
    await this.reload();
    return 'renewed';
  }

  /** Once a day with a random shift, the first time within an hour. Nothing at all when it is off. */
  start(): void {
    if (!this.refreshing) return;
    const plan = (ms: number) => {
      this.timer = setTimeout(() => {
        plan(DAY_MS + Math.random() * 3_600_000);
        this.refresh().catch((e: unknown) => console.error('[license] refresh', e));
      }, ms);
      this.timer.unref();
    };
    plan(Math.random() * 3_600_000);
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

const Answer = z.object({ status: z.string().max(40), key: z.string().max(8192).optional() });

async function textOf(res: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((size += part.length) > REFRESH_MAX_BYTES) throw new Error('its answer is too large');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

const stored = (db: Db): Promise<string | null> =>
  db.systemTx(async (tx) => {
    await as(tx, CORE_ROLE);
    return ((await tx.query(`select key from core.license`)).rows[0]?.key as string | undefined) ?? null;
  });

/* ------------------------------------------------------------------ who, and what they see */

/**
 * The administrator of the server: the account whose verified address is KOLES_ADMIN_EMAIL. An owner of a space is not one
 * — anybody with an account may create a space and own it, and the license is the whole server's.
 */
export async function isServerAdmin(k: Kernel, tx: Tx, accountId: string): Promise<boolean> {
  if (!k.adminEmail) return false;
  await as(tx, CORE_ROLE);
  return !!(await tx.query(`select 1 from core.account where id = $1 and email_verified and lower(email) = $2`, [accountId, k.adminEmail])).rowCount;
}

/** People the package counts: accounts with a role other than guest in at least one team space. */
export const licensedPeople = (db: Db): Promise<number> =>
  db.systemTx(async (tx) => {
    await as(tx, SYSTEM_ROLE);
    const r = await tx.query(`select count(distinct m.account_id) as n from core.membership m join core.tenant t on t.id = m.tenant_id where t.kind = 'team' and m.role <> 'guest' and m.account_id <> $1`, [SYSTEM_ACTOR_ID]);
    return Number(r.rows[0].n);
  });

/**
 * The license as `/v1/me` gives it. Never the key. Whose license it is, its dates and how many people the server has are
 * for the administrator of the server alone: anybody with an account may create a team space and become its owner.
 */
export interface LicenseView {
  state: LicenseState;
  problem: LicenseProblem | null;
  org: string | null;
  tier: string | null;
  expiresAt: string | null;
  graceUntil: string | null;
  seats: number | null;
  people: number | null;
  /** `built` false — paid for, but this build has no such feature. */
  features: Array<{ name: string; built: boolean }>;
  /** Who changes the key: `here` — this person; `env` — KOLES_LICENSE_KEY; `unset` — nobody until KOLES_ADMIN_EMAIL is set; `admin` — the server's administrator, someone else. */
  manage: 'here' | 'env' | 'unset' | 'admin';
  /** This person is the server's administrator: reminders are for them alone. */
  admin: boolean;
  /** For the administrator: what the license service said (KOLES_LICENSE_REFRESH=1). */
  revoked?: boolean;
  renewable?: boolean;
}

/**
 * For the administrator of the server anywhere; for owners and admins of a team space, without the reminders. Null — not
 * theirs to see, or a Community build, which has no license to speak of. In a personal space everyone is an owner, so
 * there only the administrator sees it.
 */
export async function licenseView(k: Kernel, who: { tenantId: string; actorId: string; role: Role }): Promise<LicenseView | null> {
  if (k.edition !== 'pro') return null;
  const { admin, team } = await k.db.tx(who.tenantId, who.actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    return { admin: await isServerAdmin(k, tx, who.actorId), team: (await tx.query(`select 1 from core.tenant where id = $1 and kind = 'team'`, [who.tenantId])).rowCount === 1 };
  });
  const manager = team && (who.role === 'owner' || who.role === 'admin');
  if (!admin && !manager) return null;
  await k.license.fresh();
  const c = k.license.claims;
  const features = (c?.features ?? []).map((name) => ({ name, built: k.builtFeatures.has(name) }));
  const manage = k.license.fromEnv ? 'env' : !k.adminEmail ? 'unset' : admin ? 'here' : 'admin';
  if (!admin)
    return { state: k.license.state(), problem: null, org: null, tier: null, expiresAt: null, graceUntil: null, seats: null, people: null, features: features.filter((f) => f.built), manage, admin };
  return {
    state: k.license.state(),
    problem: k.license.problem,
    org: c?.org ?? null,
    tier: c?.tier ?? null,
    expiresAt: c?.expiresAt ?? null,
    graceUntil: c ? new Date(graceEnd(c)).toISOString() : null,
    seats: c?.seats ?? null,
    people: await licensedPeople(k.db),
    features,
    manage,
    admin,
    revoked: k.license.revoked,
    renewable: k.license.renewable,
  };
}

/* ------------------------------------------------------------------ commands */

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const MEMBERS: readonly Role[] = ['owner', 'admin', 'member', 'guest'];

async function onlyServerAdmin(ctx: CoreCommandContext) {
  if (!(await isServerAdmin(ctx.kernel, ctx.tx, ctx.actorId))) throw new KolesError('forbidden', 'only the administrator of the server (KOLES_ADMIN_EMAIL) changes the license');
  if (ctx.kernel.license.fromEnv) throw new KolesError('conflict', 'the license is set by KOLES_LICENSE_KEY: change it there and restart the server');
}

async function changed(ctx: CoreCommandContext) {
  await ctx.tx.query(`select pg_notify('koles_tenant', $1)`, [ctx.tenantId]);
  ctx.after(() => ctx.kernel.license.reload());
}

export const LICENSE_COMMANDS: Record<string, CoreCommandDef> = {
  'core.license.set': def({
    description: 'Enter the license key of this server (the administrator of the server only).',
    scope: 'space',
    roles: MEMBERS,
    effect: 'admin',
    token: false,
    input: z.object({ key: z.string().max(8192).transform(cleanLicenseKey) }),
    // the bus writes the input down: the key must not be in it
    audit: (i) => licenseSummary(i.key),
    handler: async (ctx, i) => {
      await onlyServerAdmin(ctx);
      let claims: LicenseClaims;
      try {
        claims = ctx.kernel.license.verify(i.key);
      } catch (e) {
        if (e instanceof LicenseError) throw new KolesError('bad_input', e.message, { problem: e.problem });
        throw e;
      }
      await ctx.tx.query(
        `insert into core.license (key, set_by) values ($1, $2)
         on conflict (id) do update set key = excluded.key, set_by = excluded.set_by, set_at = now()`,
        [i.key, ctx.actorId],
      );
      await changed(ctx);
      return { licenseId: claims.licenseId, tier: claims.tier, expiresAt: claims.expiresAt };
    },
  }),

  'core.license.remove': def({
    description: 'Remove the license key of this server (the administrator of the server only). Nothing is deleted: Pro data stays readable.',
    scope: 'space',
    roles: MEMBERS,
    effect: 'admin',
    token: false,
    input: z.object({}),
    handler: async (ctx) => {
      await onlyServerAdmin(ctx);
      const r = (await ctx.tx.query(`delete from core.license returning key`)).rows[0] as { key: string } | undefined;
      if (!r) throw new KolesError('not_found', 'there is no license key');
      await changed(ctx);
      return { licenseId: licenseSummary(r.key)?.licenseId ?? null };
    },
  }),
};
