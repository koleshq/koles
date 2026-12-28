/**
 * Reads of the core that are not entities, declared like its commands (ADR 0023): what they take, who may ask, what they say.
 * MCP and the OpenAPI document learn them from here. `modules` — the modules the caller reaches: nothing else is named.
 */
import { z } from 'zod';
import { as, CORE_ROLE, type Tx } from './db.ts';
import { revisions } from './discussion.ts';
import { groupsOf } from './fields.ts';
import { fileUsage } from './files.ts';
import { inboxSignals } from './inbox.ts';
import type { Scope } from './grant.ts';
import type { Kernel } from './kernel.ts';
import type { Role } from './manifest.ts';

export interface CoreQueryContext {
  k: Kernel;
  tenantId: string;
  actorId: string;
  modules: readonly string[];
}

export interface CoreQueryDef<I extends z.ZodType = z.ZodType> {
  input: I;
  description: string;
  roles: readonly Role[];
  /** The scope a token needs. */
  scope: Scope;
  handler: (ctx: CoreQueryContext, input: z.infer<I>) => Promise<unknown>;
}

const def = <I extends z.ZodType>(d: CoreQueryDef<I>) => d;
const ALL: readonly Role[] = ['owner', 'admin', 'member', 'guest'];
const MANAGERS: readonly Role[] = ['owner', 'admin'];

/** Open invites of the transaction's space; the caller has checked who asks. */
export async function openInvites(tx: Tx): Promise<unknown[]> {
  await as(tx, CORE_ROLE);
  return (
    await tx.query(
      `select i.id, i.email, i.role, i.created_at as "createdAt", i.expires_at as "expiresAt", a.name as "invitedBy" from core.invite i
       join core.account a on a.id = i.invited_by where i.accepted_at is null and i.revoked_at is null and i.expires_at > now() order by i.created_at desc`,
    )
  ).rows;
}

export const CORE_QUERIES: Record<string, CoreQueryDef> = {
  'core.members': def({
    description: 'People of this space: id, name, role, time zone and groups. Filter by a part of the name.',
    roles: ALL,
    scope: 'read',
    input: z.object({ name: z.string().max(80).optional() }),
    handler: ({ k, tenantId, actorId, modules }, i) =>
      k.db.tx(
        tenantId,
        actorId,
        async (tx) => {
          await as(tx, CORE_ROLE);
          const rows = (
            await tx.query(
              `select a.id, a.name, m.role, coalesce(a.time_zone, 'UTC') as "timeZone" from core.membership m join core.account a on a.id = m.account_id
               where $1::text is null or position(lower($1) in lower(a.name)) > 0 order by a.name, a.id`,
              [i.name ?? null],
            )
          ).rows as Array<{ id: string; name: string; role: Role; timeZone: string }>;
          const groups = await groupsOf(k, tx, rows.map((r) => r.id));
          return { members: rows.map((r) => ({ ...r, groups: [...(groups.get(r.id) ?? [])].toSorted() })) };
        },
        modules,
      ),
  }),
  'core.message.revisions': def({
    description: 'Earlier texts of an edited message.',
    roles: ALL,
    scope: 'read',
    input: z.object({ id: z.uuid() }),
    handler: ({ k, tenantId, actorId, modules }, i) => revisions(k, tenantId, actorId, i.id, modules),
  }),
  'core.file.usage': def({
    description: 'File storage of this space: bytes used, the quota, the largest file.',
    roles: ALL,
    scope: 'read',
    input: z.object({}),
    handler: ({ k, tenantId, actorId }) => fileUsage(k, tenantId, actorId),
  }),
  'core.inbox.signals': def({
    description: 'How often people marked inbox items "not for me", per source and kind (owners and admins).',
    roles: MANAGERS,
    scope: 'read',
    input: z.object({}),
    handler: async ({ k, tenantId, actorId, modules }) => {
      const { signals } = await inboxSignals(k, tenantId, actorId);
      return { signals: signals.filter((s) => s.group === 'core' || modules.includes(s.group)) };
    },
  }),
  'core.invites': def({
    description: 'Open invites to this space with their addresses (owners and admins).',
    roles: MANAGERS,
    scope: 'admin',
    input: z.object({}),
    handler: async ({ k, tenantId, actorId }) => ({ invites: await k.db.tx(tenantId, actorId, openInvites) }),
  }),
};
