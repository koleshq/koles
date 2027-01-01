/**
 * When a workspace of the demo was filled is nobody's business (ADR 0029): the next one is made when somebody enters, so its times
 * would tell its visitor when that was, to the second, and a person who chooses the moment of entering would be saying something.
 * So at the door they are written over: what was made in filling becomes so many seconds before the entry of the visitor who gets it.
 */
import type pg from 'pg';

const STEP_MS = 1000;
/** The clocks of the server and of its database may differ a little. */
const SKEW_MS = 5000;
/** As `toISOString` writes them and as Postgres puts them into JSON. */
const TIMES = /\b20\d\d-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)/g;

interface Table {
  name: string;
  times: string[];
  json: string[];
}
interface Row {
  at: string;
  times: Array<Date | null>;
  json: Array<string | null>;
}

/** Every table with rows of a space, and where there may be a time in them. The outbox is the server's own: nobody reads it. */
async function tablesOf(c: pg.Client, schemas: string[]): Promise<Table[]> {
  const { rows } = await c.query(
    `select format('%I.%I', n.nspname, r.relname) as name,
            array_remove(array_agg(case when a.atttypid = 'timestamptz'::regtype then quote_ident(a.attname) end), null) as times,
            array_remove(array_agg(case when a.atttypid = 'jsonb'::regtype then quote_ident(a.attname) end), null) as json
     from pg_class r join pg_namespace n on n.oid = r.relnamespace join pg_attribute a on a.attrelid = r.oid
     where n.nspname = any($1) and r.relkind = 'r' and r.relname <> 'outbox' and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
       and a.atttypid in ('timestamptz'::regtype, 'jsonb'::regtype)
       and exists (select 1 from pg_attribute t where t.attrelid = r.oid and t.attname = 'tenant_id' and not t.attisdropped)
     group by 1 order by 1`,
    [schemas],
  );
  return rows as Table[];
}

/** In the caller's transaction, past row-level security. The order of things stays, the pauses between them do not. */
export async function asIfJustMade(c: pg.Client, tenantId: string, schemas: string[], entered: Date): Promise<void> {
  const from = ((await c.query(`select created_at as at from core.tenant where id = $1`, [tenantId])).rows[0].at as Date).getTime() - SKEW_MS;
  const to = Date.now() + SKEW_MS;

  const found: Array<{ table: Table; rows: Row[] }> = [];
  const seen = new Set<number>();
  for (const table of await tablesOf(c, schemas)) {
    const columns = [...table.times, ...table.json.map((j) => `${j}::text`)].join(', ');
    const res = await c.query({ text: `select ctid::text, ${columns} from ${table.name} where tenant_id = $1 for update`, values: [tenantId], rowMode: 'array' });
    const n = table.times.length;
    const rows = (res.rows as unknown[][]).map((r) => ({ at: r[0], times: r.slice(1, n + 1), json: r.slice(n + 1) }) as Row);
    for (const r of rows) {
      const all = [...r.times.flatMap((d) => (d ? [d.getTime()] : [])), ...r.json.flatMap((j) => (j?.match(TIMES) ?? []).map((m) => Date.parse(m)))];
      for (const t of all) if (t >= from && t <= to) seen.add(t);
    }
    found.push({ table, rows });
  }

  const order = [...seen].toSorted((a, b) => a - b);
  const told = new Map(order.map((t, i) => [t, new Date(entered.getTime() - (order.length - i) * STEP_MS)]));
  for (const { table, rows } of found) {
    const changed = rows
      .map((r) => ({
        at: r.at,
        times: r.times.map((d) => (d && told.get(d.getTime())) ?? null),
        json: r.json.map((j) => {
          const now = j?.replace(TIMES, (m) => told.get(Date.parse(m))?.toISOString() ?? m);
          return now === undefined || now === j ? null : now;
        }),
      }))
      .filter((r) => [...r.times, ...r.json].some((v) => v !== null));
    if (!changed.length) continue;
    const columns = [
      ...table.times.map((name, i) => ({ name, type: 'timestamptz', values: changed.map((r) => r.times[i]) })),
      ...table.json.map((name, i) => ({ name, type: 'jsonb', values: changed.map((r) => r.json[i]) })),
    ];
    const set = columns.map((x, i) => `${x.name} = coalesce(u.v${i}, t.${x.name})`).join(', ');
    const given = columns.map((x, i) => `$${i + 2}::${x.type}[]`).join(', ');
    const names = columns.map((_, i) => `v${i}`).join(', ');
    await c.query(`update ${table.name} as t set ${set} from unnest($1::tid[], ${given}) as u(row, ${names}) where t.ctid = u.row`, [changed.map((r) => r.at), ...columns.map((x) => x.values)]);
  }
}
