/** What every tool is given and what they share (ADR 0023, ADR 0024). */
import type { z } from 'zod';
import { as, CORE_ROLE } from '../db.ts';
import { auditReads } from '../fields.ts';
import type { Grant, Scope } from '../grant.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import type { TokenCaller } from '../tokens.ts';
import type { Catalog } from './catalog.ts';
import { clean, idsOf } from './shape.ts';
import type { Tickets } from './tickets.ts';

/** The four widgets (`ui://koles/<name>-<hash>.html`). */
export type Widget = 'task' | 'board' | 'digest' | 'thread';

/** An answer with two faces: short text for the model and any client, data for the widget — the same facts, read once. */
export class View {
  readonly text: string;
  readonly data: Record<string, unknown>;
  constructor(text: string, data: Record<string, unknown>) {
    this.text = text;
    this.data = data;
  }
}

/** One call: who, with what, and how much may be said. */
export interface Call {
  k: Kernel;
  who: TokenCaller;
  cat: Catalog;
  grant: Grant;
  /** Written to the audit with every command. */
  meta: Record<string, unknown>;
  tickets: Tickets;
  maxChars: number;
  /** Counts `n` commands against the token's limit; throws `rate_limited`. */
  spend(n: number): void;
  /** For the journal: what was called and in which transaction. */
  note: { names: string[]; tx?: string };
}

export interface Tool {
  title: string;
  description: string;
  input: z.ZodObject;
  /** Listed only for a caller with one of these scopes; `read` — changes nothing. */
  needs: readonly Scope[];
  /** Reaches people outside this server (an invite is a letter). */
  openWorld?: boolean;
  /** The widget its answers are drawn with (ui.ts). */
  widget?: Widget;
  /** Absent for a space where it has nothing to show. */
  when?(cat: Catalog): boolean;
  /** What a client keeps, or a `View` of it. */
  run(c: Call, input: any): Promise<unknown>;
}

export const tool = <I extends z.ZodObject>(t: Omit<Tool, 'input' | 'run'> & { input: I; run(c: Call, input: z.infer<I>): Promise<unknown> }): Tool => t;
export const badInput = (m: string) => new KolesError('bad_input', m);

export const dayIn = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export const inSpace = <T>(c: Call, fn: Parameters<Kernel['db']['tx']>[2]) => c.k.db.tx(c.who.tenantId, c.who.actorId, fn, c.grant.modules) as Promise<T>;

export const myZone = (c: Call): Promise<string> =>
  inSpace(c, async (tx) => {
    await as(tx, CORE_ROLE);
    return (await tx.query(`select core.time_zone_of($1::uuid) as tz`, [c.who.actorId])).rows[0].tz as string;
  });

/** Names of the members among the ids in an answer. */
export async function people(c: Call, v: unknown): Promise<Record<string, string> | undefined> {
  const ids = [...idsOf(v)];
  if (!ids.length) return undefined;
  const rows = await inSpace<Array<{ id: string; name: string }>>(c, async (tx) => {
    await as(tx, CORE_ROLE);
    return (await tx.query(`select a.id, a.name from core.membership m join core.account a on a.id = m.account_id where a.id = any($1::uuid[])`, [ids])).rows;
  });
  return rows.length ? Object.fromEntries(rows.map((r) => [r.id, clean(r.name)])) : undefined;
}

/** Personal fields that went into an answer are journalled like any the AI reads (D63). */
export async function auditPersonal(c: Call, reads: Array<{ entityId: string; fields: string[] }>) {
  const some = reads.filter((r) => r.fields.length);
  if (some.length) await inSpace(c, (tx) => auditReads(tx, c.who.tenantId, c.who.actorId, some, 'ai', c.who.tokenId));
}
