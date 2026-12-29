/**
 * Incoming webhooks (ADR 0027): an address another service posts messages to, in the format of Slack's incoming webhooks —
 * a tool that can post to Slack posts here once its address is changed. `POST /v1/hooks/koles_hook_…`, JSON or a form with
 * `payload=`; answers in Slack's words (`ok`, `no_text`, `invalid_token`…).
 *
 * The address is the secret. The database holds its SHA-256; a person sees it once. A message goes to the one discussion the
 * hook was made for, from the system actor under the hook's name; it mentions nobody and asks nobody.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE } from '../db.ts';
import { BODY_MAX, postMessage } from '../discussion.ts';
import type { GraphWriter } from '../graph.ts';
import { KolesError, visibleSql, type Kernel } from '../kernel.ts';
import type { Role } from '../manifest.ts';
import type { CoreCommandContext, CoreCommandDef } from '../spaces.ts';
import { attachmentText, blocksText, mrkdwn } from '../slack/markup.ts';
import { SYSTEM_ACTOR_ID } from '../system.ts';
import { HookName, WEBHOOK_LIMITS } from './outgoing.ts';

const PREFIX = 'koles_hook_';
const TOKEN = /^koles_hook_[A-Za-z0-9_-]{43}$/;
export const newHookToken = () => PREFIX + randomBytes(32).toString('base64url');
export const hookHash = (token: string) => createHash('sha256').update(token).digest('hex');
export const hookPath = (token: string) => `/v1/hooks/${token}`;

export const HOOK_BODY_MAX = 256 * 1024;
/** Messages in a minute: through one address, and into one space. */
export const HOOK_RATE = { perHook: 60, perSpace: 300 } as const;

export const HookRequest = z.object({ name: HookName, discussionId: z.uuid() });

/** What Slack says when it refuses; the status goes with it. */
export class HookRefused extends Error {
  readonly status: 400 | 403 | 404 | 410;
  constructor(status: 400 | 403 | 404 | 410, code: string) {
    super(code);
    this.status = status;
  }
}

/** The payload of a request: the JSON body, or the `payload` field of a form. */
export function payloadOf(contentType: string | undefined, raw: string): Record<string, unknown> {
  const form = /^application\/x-www-form-urlencoded\b/i.test(contentType ?? '');
  try {
    const v: unknown = JSON.parse(form ? (new URLSearchParams(raw).get('payload') ?? '') : raw);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* said below */
  }
  throw new HookRefused(400, 'invalid_payload');
}

/** The message a payload makes. As in Slack, with `blocks` the `text` is only their short form and is not shown. */
export function messageOf(p: Record<string, unknown>): string {
  const blocks = blocksText(p.blocks).text;
  const parts = [blocks || (typeof p.text === 'string' ? (p.mrkdwn === false ? p.text : mrkdwn(p.text)) : ''), ...(Array.isArray(p.attachments) ? p.attachments.slice(0, 20).map((a) => attachmentText(a).text) : [])];
  const text = parts.filter((s) => s.trim()).join('\n').trim();
  if (!text) throw new HookRefused(400, 'no_text');
  return text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text;
}

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const MANAGERS: readonly Role[] = ['owner', 'admin'];
const manage = { scope: 'space', roles: MANAGERS, effect: 'admin', token: false } as const;
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const none = () => new KolesError('not_found', 'incoming webhook not found');

/** The discussion a person points a hook at: a standalone one they see themselves. */
async function target(ctx: CoreCommandContext, id: string) {
  await as(ctx.tx, CORE_ROLE);
  const d = (await ctx.tx.query(`select d.read_only, d.archived_at from core.discussion d join core.entity e on e.id = d.id where d.id = $1 and d.subject_id is null and ${visibleSql('$2', 'e.audience')}`, [id, ctx.actorId])).rows[0] as
    | { read_only: boolean; archived_at: Date | null }
    | undefined;
  if (!d || d.archived_at) throw new KolesError('not_found', 'conversation not found');
  if (d.read_only) throw new KolesError('conflict', 'this conversation is read-only');
}

export const INCOMING_COMMANDS: Record<string, CoreCommandDef> = {
  'core.hook.create': def({
    ...manage,
    description: 'Make an address that posts messages to a conversation.',
    input: HookRequest.extend({ id: z.uuid(), hash: Hash, hint: z.string().max(8) }),
    audit: ({ hash: _hash, ...rest }) => rest,
    handler: async (ctx, i) => {
      await target(ctx, i.discussionId);
      await ctx.tx.query(`select pg_advisory_xact_lock(hashtext('core.webhook'), hashtext($1))`, [ctx.tenantId]);
      const max = ctx.kernel.webhooks?.limits.incoming ?? WEBHOOK_LIMITS.incoming;
      if (Number((await ctx.tx.query(`select count(*) as n from core.incoming_hook where revoked_at is null`)).rows[0].n) >= max) throw new KolesError('conflict', `a space has at most ${max} incoming webhooks: revoke one first`);
      await ctx.tx.query(`insert into core.incoming_hook (id, tenant_id, name, discussion_id, token_hash, hint, created_by) values ($1, $2, $3, $4, $5, $6, $7)`, [i.id, ctx.tenantId, i.name, i.discussionId, i.hash, i.hint, ctx.actorId]);
      return { id: i.id };
    },
  }),

  'core.hook.rotate': def({
    ...manage,
    description: 'Give an incoming webhook a new address; the old one stops at once.',
    input: z.object({ id: z.uuid(), hash: Hash, hint: z.string().max(8) }),
    audit: ({ hash: _hash, ...rest }) => rest,
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      // a new address lets its holder write there: as to make one, they have to see the conversation; to revoke it they need not
      const h = (await ctx.tx.query(`select ${visibleSql('$2', 'e.audience')} as sees from core.incoming_hook h join core.entity e on e.id = h.discussion_id where h.id = $1 and h.revoked_at is null`, [i.id, ctx.actorId])).rows[0] as { sees: boolean } | undefined;
      if (!h) throw none();
      if (!h.sees) throw new KolesError('forbidden', 'only somebody who sees its conversation gives it a new address; you can revoke it');
      if (!(await ctx.tx.query(`update core.incoming_hook set token_hash = $2, hint = $3 where id = $1 and revoked_at is null`, [i.id, i.hash, i.hint])).rowCount) throw none();
      return { id: i.id };
    },
  }),

  'core.hook.revoke': def({
    ...manage,
    description: 'Revoke an incoming webhook: its address stops for good.',
    input: z.object({ id: z.uuid() }),
    handler: async (ctx, i) => {
      await as(ctx.tx, CORE_ROLE);
      if (!(await ctx.tx.query(`update core.incoming_hook set revoked_at = now() where id = $1 and revoked_at is null`, [i.id])).rowCount) throw none();
      return { id: i.id };
    },
  }),

  'core.hook.post': def({
    description: 'A message that came to an incoming webhook.',
    scope: 'space',
    roles: 'any',
    effect: 'write',
    token: false,
    input: z.object({ hookId: z.uuid(), body: z.string().min(1).max(BODY_MAX) }),
    audit: ({ hookId, body }) => ({ hookId, length: body.length }),
    handler: async (ctx, i) => {
      if (ctx.actorId !== SYSTEM_ACTOR_ID || ctx.source !== 'webhook') throw new KolesError('forbidden', 'only an incoming webhook posts this way');
      await as(ctx.tx, CORE_ROLE);
      const h = (await ctx.tx.query(`update core.incoming_hook set last_used_at = now() where id = $1 and revoked_at is null returning name, discussion_id`, [i.hookId])).rows[0] as { name: string; discussion_id: string } | undefined;
      if (!h) throw none();
      const w = (ctx as CoreCommandContext & { graph: GraphWriter }).graph;
      w.system = true; // the hook stands for its conversation: nobody's eyes to check
      const r = await postMessage({ w, role: null, source: 'webhook' }, { discussionId: h.discussion_id, body: i.body, authorName: h.name });
      return { id: r.id };
    },
  }),
};

/** The hook of an address, or null: mistyped, unknown and revoked alike. */
export async function hookOf(k: Kernel, token: string): Promise<{ id: string; tenantId: string } | null> {
  if (!TOKEN.test(token)) return null;
  return k.db.systemTx(async (tx) => ((await tx.query(`select id, tenant_id as "tenantId" from core.incoming_hook where token_hash = $1 and revoked_at is null`, [hookHash(token)])).rows[0] as { id: string; tenantId: string } | undefined) ?? null);
}

export async function receive(k: Kernel, hook: { id: string; tenantId: string }, payload: Record<string, unknown>): Promise<void> {
  const body = messageOf(payload);
  try {
    await k.execute({ tenantId: hook.tenantId, actorId: SYSTEM_ACTOR_ID, source: 'webhook', command: 'core.hook.post', input: { hookId: hook.id, body } });
  } catch (e) {
    if (e instanceof KolesError && e.code === 'conflict') throw new HookRefused(410, 'channel_is_archived');
    if (e instanceof KolesError && e.code === 'not_found') throw new HookRefused(404, 'channel_not_found');
    throw e;
  }
}

export async function listHooks(k: Kernel, tenantId: string, actorId: string) {
  return k.db.tx(tenantId, actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    return (
      await tx.query(
        `select h.id, h.name, h.hint, h.discussion_id as "discussionId", h.created_at as "createdAt", h.last_used_at as "lastUsedAt",
                case when ${visibleSql('$1', 'e.audience')} then e.title end as conversation
         from core.incoming_hook h left join core.entity e on e.id = h.discussion_id where h.revoked_at is null order by h.created_at, h.id`,
        [actorId],
      )
    ).rows as Array<Record<string, unknown>>;
  });
}
