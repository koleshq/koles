/**
 * Outgoing webhooks (ADR 0027): the space's events, posted to addresses its owners and admins named.
 *
 *   what     only what every member of the space sees: an event about anything narrower (a private channel, a direct message, a
 *            private project) is never sent and leaves no trace in the log. Checked when the event comes and again when the
 *            request is made. The body carries the event's ids and the object as it is at that moment, with its public fields.
 *   where    a public https address: the checks of `oauth/net.ts` run for every attempt, the connection goes to the address that
 *            was checked, a redirect is an answer like any other and is not followed. The answer's body is never read. With
 *            KOLES_WEBHOOKS_ALLOW_PRIVATE=1 also an address in a private network (this machine's own there too), never loopback or a cloud's metadata.
 *   when     the dispatcher puts a wanted event into the queue `core.webhook.event`; it becomes one `core.webhook_delivery` per
 *            webhook, and each is sent through `core.webhook.send`. Anything but 2xx is tried again by `RETRY_S`, then given
 *            up. The job `webhook.sweep` takes what a restart lost and erases the log after `KEEP_DAYS`.
 *   the log  keeps no text: of the event only its ids and facts (`factsOf`), the attempt's outcome, and a preview of the body in
 *            which every text is replaced with its length. A title is read from the object when the request is made.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from '../db.ts';
import { fieldClassesIn } from '../fields.ts';
import { inModules, KolesError, type Kernel } from '../kernel.ts';
import type { DomainEvent, Role } from '../manifest.ts';
import { FetchRefused, POST_NET, postTo, targetOf, type PostNet } from '../oauth/net.ts';
import { hasControls, type CoreCommandDef } from '../spaces.ts';
import { AUDIENCE_MEMBERS, SYSTEM_ACTOR_ID } from '../system.ts';
import { signatureHeaders } from './sign.ts';

export const WEBHOOK_EVENT_QUEUE = 'core.webhook.event';
export const WEBHOOK_SEND_QUEUE = 'core.webhook.send';

/** Seconds before the 2nd, 3rd… attempt: eight attempts in about 21 hours. */
export const RETRY_S = [10, 60, 300, 1800, 7200, 21_600, 43_200] as const;
/** How long an attempt may hold its delivery before the sweep takes it again. */
const LEASE_S = 120;
const RETRY_AFTER_MAX_S = 3600;
/** Deliveries given up on in a row, after which the server switches the webhook off. */
export const FAILURES_MAX = 10;
export const KEEP_DAYS = 14;
export const PING = 'webhook.ping';

export interface WebhookLimits {
  /** Webhooks of one space, and incoming addresses of one space. */
  outgoing: number;
  incoming: number;
  /** Deliveries of one space in an hour. */
  perHour: number;
}
export const WEBHOOK_LIMITS: WebhookLimits = { outgoing: 20, incoming: 50, perHour: 5000 };

/** The core's own events; a module's are in its manifest. */
const CORE_EVENTS = ['core.message.posted', 'core.message.edited', 'core.message.deleted', 'core.message.restored', 'core.relation.linked', 'core.relation.unlinked'];

export const webhookEvents = (k: Kernel): string[] => [...CORE_EVENTS, ...k.manifests().flatMap((m) => Object.keys(m.events))].toSorted();

export interface EventJob {
  tenantId: string;
  event: DomainEvent;
}
export interface SendJob {
  tenantId: string;
  id: string;
}

/* ------------------------------------------------------------------ the body */

interface Subject {
  id: string;
  type: string;
  module: string;
  title: string;
  state: string;
  data: Record<string, unknown>;
  deleted: boolean;
}

const uuidRe = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The payload's key that names what the event is about: `core.message.posted` → `messageId`, `core.relation.linked` → `id`. */
function subjectIdOf(event: string, payload: Record<string, unknown>): string | null {
  const v = payload[`${event.split('.').at(-2)}Id`] ?? payload.id;
  return typeof v === 'string' && uuidRe.test(v) ? v : null;
}

/**
 * The event's object, or null when some object the event names is not for every member's eyes — then nothing is sent. An event
 * whose objects are not in the graph is not sent either: nobody can tell whom it is for.
 */
async function openSubject(k: Kernel, tx: Tx, event: string, payload: unknown): Promise<{ subject: Subject | null } | null> {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const ids = [...new Set(Object.values(p).flat().filter((v): v is string => typeof v === 'string' && uuidRe.test(v)))];
  const enabled = await k.enabledModules(tx);
  await as(tx, CORE_ROLE);
  const rows = (
    await tx.query(
      `select e.id, e.type, e.module, e.title, e.state, e.data, e.deleted_at is not null as deleted,
              case when e.acl_ref is null then e.audience else r.audience end as audience, e.acl_ref is not null and r.id is null as lost
       from core.entity e left join core.entity r on r.id = e.acl_ref where e.id = any($1::uuid[])`,
      [ids],
    )
  ).rows as Array<Subject & { audience: string[] | null; lost: boolean }>;
  if (!rows.length || rows.some((r) => r.lost || (r.audience !== null && !r.audience.includes(AUDIENCE_MEMBERS)) || !inModules(enabled, r.module, r.data))) return null;
  const id = subjectIdOf(event, p);
  const s = rows.find((r) => r.id === id);
  if (!s) return { subject: null };
  const closed = (await fieldClassesIn(k, tx, [s.type])).of(s.type);
  return { subject: { id: s.id, type: s.type, module: s.module, title: s.title, state: s.state, deleted: s.deleted, data: s.deleted ? {} : Object.fromEntries(Object.entries(s.data).filter(([f]) => !closed.has(f))) } };
}

/** Values a preview keeps as they are: they say what happened, not what was written. */
const PLAIN = new Set(['type', 'state', 'module', 'source', 'slug', 'key', 'category', 'priority', 'parentType', 'parentModule', 'ownerModule', 'subjectType']);

/** An id, a date, or one word of a field that says what happened: anything else is somebody's text. */
const isFact = (v: string, key: string) => uuidRe.test(v) || /^\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:\d\d))?$/.test(v) || (PLAIN.has(key) && /^[\w.:-]{1,80}$/.test(v));

const keepFacts = (v: unknown, key: string): unknown => {
  if (typeof v === 'string') return isFact(v, key) ? v : undefined;
  if (Array.isArray(v)) return v.map((x) => keepFacts(x, key)).filter((x) => x !== undefined);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keepFacts(x, k)] as const).filter(([, x]) => x !== undefined));
  return v;
};

/**
 * The event's own fields without its texts (`title` of `tasks.task.created`): what is queued, kept with the delivery and sent as
 * `data`. A receiver finds the title in `object`.
 */
export function factsOf(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {};
  return keepFacts(payload, '') as Record<string, unknown>;
}

/** The body with every text replaced by its length. */
export function redact(v: unknown, key = ''): unknown {
  if (typeof v === 'string') return isFact(v, key) ? v : `[${v.length} characters]`;
  if (Array.isArray(v)) return v.map((x) => redact(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  return v;
}

/* ------------------------------------------------------------------ sending */

interface Leased {
  id: string;
  event: string;
  eventId: string;
  actorId: string;
  payload: Record<string, unknown>;
  eventAt: Date;
  attempts: number;
  webhookId: string;
  url: string;
  secret: string;
  enabled: boolean;
}

export class Webhooks {
  private readonly k: Kernel;
  private readonly net: PostNet;
  readonly limits: WebhookLimits;
  readonly allowPrivate: boolean;

  constructor(k: Kernel, opts: { net?: PostNet; limits?: Partial<WebhookLimits>; allowPrivate?: boolean } = {}) {
    this.k = k;
    this.allowPrivate = opts.allowPrivate ?? false;
    this.net = opts.net ?? POST_NET;
    this.limits = { ...WEBHOOK_LIMITS, ...opts.limits };
  }

  private inSpace<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
      await as(tx, CORE_ROLE);
      return fn(tx);
    });
  }

  /** Whether an address may be used at all; said when a person enters it, checked again before every request. */
  async check(url: string): Promise<{ isPrivate: boolean }> {
    try {
      const { isPrivate } = await targetOf(url, this.net, { allowPrivate: this.allowPrivate });
      return { isPrivate };
    } catch (e) {
      if (e instanceof FetchRefused) throw new KolesError('bad_input', `this address cannot be used: ${e.message}`);
      throw e;
    }
  }

  /** Which of these events some webhook of their space wants, without their texts (the dispatcher's transaction, system role). */
  async wanted(tx: Tx, events: readonly DomainEvent[]): Promise<DomainEvent[]> {
    if (!events.length) return [];
    const rows = (await tx.query(`select tenant_id, events from core.webhook where enabled and tenant_id = any($1::uuid[])`, [[...new Set(events.map((e) => e.tenantId))]])).rows as Array<{ tenant_id: string; events: string[] }>;
    return events.filter((e) => rows.some((r) => r.tenant_id === e.tenantId && (r.events.includes('*') || r.events.includes(e.name)))).map((e) => ({ ...e, payload: factsOf(e.payload) }));
  }

  /** An event → a delivery for each webhook that wants it. The same event again adds none. */
  async accept({ tenantId, event }: EventJob): Promise<SendJob[]> {
    return this.inSpace(tenantId, async (tx) => {
      if (!(await openSubject(this.k, tx, event.name, event.payload))) return [];
      await as(tx, CORE_ROLE);
      const hooks = (await tx.query(`select id from core.webhook where enabled and events && $1::text[] order by id`, [['*', event.name]])).rows.map((r) => r.id as string);
      if (!hooks.length) return [];
      await tx.query(`select pg_advisory_xact_lock(hashtext('core.webhook'), hashtext($1))`, [tenantId]);
      const sent = Number((await tx.query(`select count(*) as n from core.webhook_delivery where created_at > now() - interval '1 hour'`)).rows[0].n);
      const take = hooks.slice(0, Math.max(0, this.limits.perHour - sent));
      const over = hooks.slice(take.length);
      if (over.length) await tx.query(`update core.webhook set dropped = dropped + 1 where id = any($1::uuid[])`, [over]);
      const out: SendJob[] = [];
      for (const webhookId of take) {
        const id = await insertDelivery(tx, tenantId, webhookId, event);
        if (id) out.push({ tenantId, id });
      }
      return out;
    });
  }

  /** One attempt. Returns the seconds until the next one; null — it is over, or somebody else's. */
  async send({ tenantId, id }: SendJob): Promise<number | null> {
    const job = await this.inSpace(tenantId, async (tx) => {
      const d = (
        await tx.query(
          `update core.webhook_delivery d set attempts = attempts + 1, last_attempt_at = now(), next_attempt_at = now() + make_interval(secs => $2)
           from core.webhook w where d.id = $1 and w.id = d.webhook_id and d.state = 'pending' and d.next_attempt_at <= now()
           returning d.id, d.event, d.event_id as "eventId", d.actor_id as "actorId", d.payload, d.event_at as "eventAt", d.attempts, w.id as "webhookId", w.url, w.secret, w.enabled`,
          [id, LEASE_S],
        )
      ).rows[0] as Leased | undefined;
      if (!d) return null;
      const open = d.event === PING ? { subject: null } : await openSubject(this.k, tx, d.event, d.payload);
      await as(tx, CORE_ROLE);
      if (!d.enabled || !open) {
        await tx.query(`update core.webhook_delivery set state = 'skipped', error = $2 where id = $1`, [id, d.enabled ? 'not everyone in the space sees it any more' : 'the webhook is switched off']);
        return null;
      }
      const space = (await tx.query(`select id, slug from core.tenant where id = $1`, [tenantId])).rows[0] as { id: string; slug: string };
      const body = { id: d.eventId, type: d.event, timestamp: d.eventAt.toISOString(), space, actorId: d.actorId, data: d.payload, object: open.subject };
      return { ...d, text: JSON.stringify(body), preview: redact(body) };
    });
    if (!job) return null;

    const t0 = performance.now();
    let status: number | null = null;
    let error: string | null = null;
    let retryAfter = 0;
    let refused = false;
    try {
      const headers = { 'content-type': 'application/json', 'user-agent': 'Koles-Webhooks', ...signatureHeaders(job.secret, job.id, job.text) };
      const r = await postTo(job.url, headers, Buffer.from(job.text), this.net, { allowPrivate: this.allowPrivate });
      status = r.status;
      if (/^\d{1,9}$/.test(r.retryAfter ?? '')) retryAfter = Math.min(Number(r.retryAfter), RETRY_AFTER_MAX_S);
      if (status >= 300 && status < 400) error = 'it answered with a redirect, which is not followed';
      else if (status < 200 || status >= 400) error = `it answered ${status}`;
    } catch (e) {
      // the reason a connection failed names this server's network: the log says only that it did
      error = e instanceof FetchRefused ? e.message : /in time/.test((e as Error).message) ? 'it did not answer in time' : 'the connection failed';
      refused = e instanceof FetchRefused && /public/.test(e.message);
    }
    const ms = Math.round(performance.now() - t0);
    const gone = status === 410;
    const delay = error && !refused && !gone && job.attempts <= RETRY_S.length ? Math.max(RETRY_S[job.attempts - 1]!, retryAfter) : null;
    await this.inSpace(tenantId, async (tx) => {
      const state = !error ? 'delivered' : delay === null ? 'failed' : 'pending';
      await tx.query(
        `update core.webhook_delivery set state = $2, status = $3, error = $4, duration_ms = $5, preview = $6, next_attempt_at = now() + make_interval(secs => $7) where id = $1`,
        [id, state, status, error, ms, JSON.stringify(job.preview), delay ?? 0],
      );
      if (state === 'delivered') await tx.query(`update core.webhook set failures = 0 where id = $1 and failures > 0`, [job.webhookId]);
      if (state !== 'failed') return;
      const off = gone ? 'the receiver answered 410 Gone' : refused ? (this.allowPrivate ? 'its address is neither public nor in a private network' : 'its address is not a public one') : null;
      await tx.query(
        `update core.webhook set failures = failures + 1, enabled = enabled and $2::text is null and failures + 1 < $3,
           disabled_reason = case when enabled and ($2::text is not null or failures + 1 >= $3) then coalesce($2, 'too many deliveries failed in a row') else disabled_reason end
         where id = $1`,
        [job.webhookId, off, FAILURES_MAX],
      );
    });
    return delay;
  }

  /** Deliveries whose time came and that no queue holds: after a restart. */
  async due(limit = 500): Promise<SendJob[]> {
    return this.k.db.systemTx(
      async (tx) =>
        (await tx.query(`select tenant_id as "tenantId", id from core.webhook_delivery where state = 'pending' and next_attempt_at < now() - interval '30 seconds' order by next_attempt_at limit $1`, [limit])).rows as SendJob[],
    );
  }

  async purge(now = new Date()): Promise<{ purged: number }> {
    const before = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString();
    return this.k.db.systemTx(async (tx) => ({ purged: (await tx.query(`delete from core.webhook_delivery where created_at < $1`, [before])).rowCount ?? 0 }));
  }
}

async function insertDelivery(tx: Tx, tenantId: string, webhookId: string, e: Pick<DomainEvent, 'id' | 'name' | 'actorId' | 'payload' | 'at'>): Promise<string | null> {
  const r = await tx.query(
    `insert into core.webhook_delivery (id, tenant_id, webhook_id, event_id, event, actor_id, payload, event_at) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (webhook_id, event_id) do nothing returning id`,
    [randomUUID(), tenantId, webhookId, e.id, e.name, e.actorId, JSON.stringify(factsOf(e.payload)), e.at],
  );
  return (r.rows[0]?.id as string | undefined) ?? null;
}

/* ------------------------------------------------------------------ commands: run by their endpoints only */

const MANAGERS: readonly Role[] = ['owner', 'admin'];
const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
export const HookName = z.string().trim().min(1).max(80).refine((s) => !hasControls(s), 'a name is one line of plain text');
const Url = z.string().trim().max(2048);
const Events = z.array(z.string().min(1).max(200)).min(1).max(100);
export const WebhookRequest = z.object({ name: HookName, url: Url, events: Events });
export const WebhookChange = z.object({ name: HookName.optional(), url: Url.optional(), events: Events.optional(), enabled: z.boolean().optional() });

/** The audit's: the address leads into a private network. Said by the endpoint, which resolved it. */
const IsPrivate = z.literal(true).optional();

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : null);
/** An address may carry a secret of its receiver: what is kept and shown of it is where it leads and how it ends. */
export const maskUrl = (url: string) => {
  const u = new URL(url);
  const rest = `${u.pathname}${u.search}`;
  return rest.length <= 1 ? u.origin : `${u.origin}/…${rest.length > 12 ? rest.slice(-4) : ''}`;
};

function checkEvents(k: Kernel, events: readonly string[]) {
  const known = new Set(['*', ...webhookEvents(k)]);
  const unknown = events.filter((e) => !known.has(e));
  if (unknown.length) throw new KolesError('bad_input', `no such event: ${unknown.join(', ')}`);
}

const manage = { scope: 'space', roles: MANAGERS, effect: 'admin', token: false } as const;
const none = () => new KolesError('not_found', 'webhook not found');

export const WEBHOOK_COMMANDS: Record<string, CoreCommandDef> = {
  'core.webhook.create': def({
    ...manage,
    description: 'Send this space’s events to an address.',
    input: WebhookRequest.extend({ id: z.uuid(), secret: z.string().regex(/^whsec_/), isPrivate: IsPrivate }),
    audit: ({ secret: _secret, url, ...rest }) => ({ ...rest, host: hostOf(url) }),
    handler: async (ctx, i) => {
      const { tx, kernel: k } = ctx;
      checkEvents(k, i.events);
      await as(tx, CORE_ROLE);
      await tx.query(`select pg_advisory_xact_lock(hashtext('core.webhook'), hashtext($1))`, [ctx.tenantId]);
      const max = k.webhooks?.limits.outgoing ?? WEBHOOK_LIMITS.outgoing;
      if (Number((await tx.query(`select count(*) as n from core.webhook`)).rows[0].n) >= max) throw new KolesError('conflict', `a space has at most ${max} webhooks: delete one first`);
      await tx.query(`insert into core.webhook (id, tenant_id, name, url, secret, events, created_by) values ($1, $2, $3, $4, $5, $6, $7)`, [i.id, ctx.tenantId, i.name, i.url, i.secret, [...new Set(i.events)], ctx.actorId]);
      return { id: i.id };
    },
  }),

  'core.webhook.update': def({
    ...manage,
    description: 'Rename a webhook, change its address or events, switch it on or off.',
    input: WebhookChange.extend({ id: z.uuid(), isPrivate: IsPrivate }),
    audit: ({ url, ...rest }) => ({ ...rest, ...(url !== undefined && { host: hostOf(url) }) }),
    handler: async (ctx, i) => {
      if (i.events) checkEvents(ctx.kernel, i.events);
      await as(ctx.tx, CORE_ROLE);
      const r = await ctx.tx.query(
        `update core.webhook set name = coalesce($2, name), url = coalesce($3, url), events = coalesce($4, events), enabled = coalesce($5, enabled),
           failures = case when $5 then 0 else failures end, dropped = case when $5 then 0 else dropped end, disabled_reason = case when $5 is null then disabled_reason end where id = $1`,
        [i.id, i.name ?? null, i.url ?? null, i.events ? [...new Set(i.events)] : null, i.enabled ?? null],
      );
      if (!r.rowCount) throw none();
      return { id: i.id };
    },
  }),

  'core.webhook.rotate': def({
    ...manage,
    description: 'Give a webhook a new signing secret; the old one stops at once.',
    input: z.object({ id: z.uuid(), secret: z.string().regex(/^whsec_/) }),
    audit: ({ id }) => ({ id }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      if (!(await ctx.tx.query(`update core.webhook set secret = $2 where id = $1`, [i.id, i.secret])).rowCount) throw none();
      return { id: i.id };
    },
  }),

  'core.webhook.delete': def({
    ...manage,
    description: 'Delete a webhook with its delivery log.',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      if (!(await ctx.tx.query(`delete from core.webhook where id = $1`, [i.id])).rowCount) throw none();
      return { id: i.id };
    },
  }),

  'core.webhook.ping': def({
    ...manage,
    description: 'Send a test event to a webhook.',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      const w = (await ctx.tx.query(`select enabled from core.webhook where id = $1`, [i.id])).rows[0] as { enabled: boolean } | undefined;
      if (!w) throw none();
      if (!w.enabled) throw new KolesError('conflict', 'the webhook is switched off');
      const id = (await insertDelivery(ctx.tx, ctx.tenantId, i.id, { id: randomUUID(), name: PING, actorId: ctx.actorId, payload: { webhookId: i.id }, at: new Date().toISOString() }))!;
      ctx.after(() => Promise.resolve(ctx.kernel.onWebhook?.({ tenantId: ctx.tenantId, id })));
      return { id };
    },
  }),

  'core.webhook.redeliver': def({
    ...manage,
    description: 'Send a finished delivery again, under the same id.',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      const d = (await ctx.tx.query(`select w.enabled from core.webhook_delivery d join core.webhook w on w.id = d.webhook_id where d.id = $1`, [i.id])).rows[0] as { enabled: boolean } | undefined;
      if (!d) throw new KolesError('not_found', 'delivery not found');
      if (!d.enabled) throw new KolesError('conflict', 'the webhook is switched off');
      // one that is on its way would go out twice at the same time
      const r = await ctx.tx.query(`update core.webhook_delivery set state = 'pending', attempts = 0, error = null, status = null, next_attempt_at = now() where id = $1 and state <> 'pending'`, [i.id]);
      if (!r.rowCount) throw new KolesError('conflict', 'this delivery is not finished: it is tried again by itself');
      ctx.after(() => Promise.resolve(ctx.kernel.onWebhook?.({ tenantId: ctx.tenantId, id: i.id })));
      return { id: i.id };
    },
  }),
};

/* ------------------------------------------------------------------ reading (owners and admins; the endpoint checks) */

export async function listWebhooks(k: Kernel, tenantId: string, actorId: string) {
  return k.db.tx(tenantId, actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select w.id, w.name, w.url, w.events, w.enabled, w.disabled_reason as "disabledReason", w.dropped, w.created_at as "createdAt",
                l.state as "lastState", l.at as "lastAt"
         from core.webhook w left join lateral (select state, coalesce(last_attempt_at, created_at) as at from core.webhook_delivery d where d.tenant_id = w.tenant_id and d.webhook_id = w.id order by created_at desc, id desc limit 1) l on true
         order by w.created_at, w.id`,
      )
    ).rows as Array<{ url: string } & Record<string, unknown>>;
    return rows.map((r) => ({ ...r, url: maskUrl(r.url) }));
  });
}

export const DELIVERIES_PAGE = 50;

/** The log of one webhook, newest first. */
export async function listDeliveries(k: Kernel, tenantId: string, actorId: string, webhookId: string, before?: string) {
  if (!uuidRe.test(webhookId) || (before !== undefined && !uuidRe.test(before))) throw none();
  return k.db.tx(tenantId, actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select id, event, state, attempts, status, error, duration_ms as "durationMs", preview, created_at as "createdAt", last_attempt_at as "lastAttemptAt",
                case when state = 'pending' then next_attempt_at end as "nextAttemptAt"
         from core.webhook_delivery where webhook_id = $1 and ($2::uuid is null or (created_at, id) < (select created_at, id from core.webhook_delivery where id = $2))
         order by created_at desc, id desc limit $3`,
        [webhookId, before ?? null, DELIVERIES_PAGE + 1],
      )
    ).rows as Array<{ id: string }>;
    const page = rows.slice(0, DELIVERIES_PAGE);
    return { deliveries: page, next: rows.length > page.length ? page.at(-1)!.id : null };
  });
}
