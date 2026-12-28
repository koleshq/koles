/**
 * The journal of calls made with API tokens (ADR 0023), `core.api_call`: reads and refusals included — what was called, how it
 * ended, how long it took. Never the input or the result. The real reason of a refusal is kept here for the space's owners
 * and admins; the caller is told only "no such capability". Kept 30 days (the core job `api.purge`).
 */
import { as, CORE_ROLE } from '../db.ts';
import type { Kernel } from '../kernel.ts';

export const CALLS_KEEP_DAYS = 30;
const PURGE_BATCH = 10_000;

export interface ApiCall {
  tenantId: string;
  actorId: string;
  tokenId: string;
  tool: string;
  names: string[];
  outcome: string;
  ms: number;
  chars: number;
  tx?: string | null;
  client?: string | null;
}

/** A lost journal row must not turn a command that ran into a failure. */
export async function recordCall(k: Kernel, c: ApiCall): Promise<void> {
  await k.db
    .tx(c.tenantId, c.actorId, async (tx) => {
      await as(tx, CORE_ROLE);
      await tx.query(`insert into core.api_call (tenant_id, token_id, account_id, tool, names, outcome, ms, chars, tx_id, client) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [
        c.tenantId,
        c.tokenId,
        c.actorId,
        c.tool,
        c.names.slice(0, 25).map((n) => n.slice(0, 200)),
        c.outcome,
        Math.round(c.ms),
        c.chars,
        c.tx ?? null,
        c.client ?? null,
      ]);
    })
    .catch((e: unknown) => console.error('[mcp] the call was not journalled:', (e as Error).message));
}

export interface ApiCallRow {
  id: number;
  tokenId: string;
  tokenName: string | null;
  accountId: string;
  accountName: string | null;
  tool: string;
  names: string[];
  outcome: string;
  ms: number;
  chars: number;
  txId: string | null;
  client: string | null;
  at: string;
}

/** The journal of a space, newest first. The caller has checked that the reader is an owner or admin. */
export async function listCalls(k: Kernel, tenantId: string, actorId: string, q: { before?: number; limit?: number } = {}): Promise<{ calls: ApiCallRow[]; next: number | null }> {
  const limit = Math.min(Math.max(1, q.limit ?? 50), 200);
  return k.db.tx(tenantId, actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(
        `select c.id::float8 as id, c.token_id as "tokenId", coalesce(t.name, g.client_name) as "tokenName", c.account_id as "accountId", a.name as "accountName", c.tool, c.names, c.outcome, c.ms, c.chars, c.tx_id as "txId", c.client, c.at
         from core.api_call c left join core.api_token t on t.id = c.token_id left join core.oauth_grant g on g.id = c.token_id left join core.account a on a.id = c.account_id
         where $1::bigint is null or c.id < $1 order by c.id desc limit $2`,
        [q.before ?? null, limit + 1],
      )
    ).rows as ApiCallRow[];
    const calls = rows.slice(0, limit);
    return { calls, next: rows.length > limit ? calls.at(-1)!.id : null };
  });
}

export async function purgeCalls(k: Kernel, now = new Date()): Promise<{ purged: number }> {
  const cutoff = new Date(now.getTime() - CALLS_KEEP_DAYS * 86_400_000).toISOString();
  let purged = 0;
  for (;;) {
    const n = await k.db.systemTx(async (tx) => (await tx.query(`delete from core.api_call where id in (select id from core.api_call where at < $1 order by at limit $2)`, [cutoff, PURGE_BATCH])).rowCount ?? 0);
    purged += n;
    if (n < PURGE_BATCH) return { purged };
  }
}
