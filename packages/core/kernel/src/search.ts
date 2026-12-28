/**
 * Search over the shared graph (ADR 0016 §2, core subsystem 11 — the full-text part). Generic over every entity of
 * every module: a module only declares `searchable` fields in its manifest, the kernel collects them into
 * core.entity.search_text on each write, and Postgres keeps the generated `search_vector` (title A + text B).
 *
 *   1. FTS: every word of the query must match, the last one as a prefix (`inv` → invoice); rank = ts_rank + title similarity.
 *   2. Not enough hits → trigram fallback on titles (`clinet` → client), ranked by word similarity, after the FTS hits.
 *
 * Only the caller's tenant (RLS on core.entity), only enabled modules, only what the caller may read — the same
 * audience predicate bootstrap/sync use (`visibleSql`), so a private task never reaches anyone outside its audience.
 * The index lookups themselves go through core.search_matches / core.title_matches (0020_search_candidates): under the
 * table's forced RLS the planner may not use a GIN index for `@@` / `<%` (not LEAKPROOF), so without them every search
 * read the whole space. They return ids of the current space only, with the score they ordered by (0021_search_rank —
 * the caller does not rank its candidates again); every read rule is applied here, to the rows read, each root of
 * visibility checked once per query (`readableSql`). Cost: the functions score every match to keep the best — the ranking
 * is exact, so a word in every message of a space is linear in the matches (~20 ms for 50 000 on an idle machine).
 */
import { as, CORE_ROLE } from './db.ts';
import { KolesError, modulesSql, visibleSql, type Kernel } from './kernel.ts';
import { derivedSql } from './inbox.ts';

export interface SearchHit {
  id: string;
  type: string;
  module: string;
  title: string;
  /** A short fragment of the searchable text around the match; null when the entity has only a title. */
  snippet: string | null;
  updatedAt: string;
}

export interface SearchRequest {
  q: string;
  /** Entity types (`tasks.task`); empty/absent = all. */
  types?: string[];
  limit?: number | string;
  /** The only modules to look in (a token's reach, ADR 0023). */
  modules?: readonly string[];
}

export const SEARCH_LIMIT = { default: 20, max: 50 } as const;
/** `<%` threshold of the typo fallback: `clinet` ↔ `client` share 3 of 7 trigrams (0.43). */
export const TRIGRAM_THRESHOLD = 0.4;
const MAX_WORDS = 8;
/**
 * The title-similarity boost (a normalised trigram comparison per row) is computed only for the best `limit × 10` (at least
 * 200) hits by text rank: a word in every message of a space (ADR 0018 §2 — 50 000 messages) would otherwise pay it on
 * every row. Fewer hits than that — the order is exactly the full one.
 */
const RERANK_FACTOR = 10;
const RERANK_MIN = 200;
/** How many index candidates (best text rank first) a search reads before the read rules; more only when too few pass. */
const CANDIDATES = 1000;

/** Query text → a safe tsquery: letters/digits only, every word required, the last one as a prefix. Null = nothing to look for. */
export function toTsQuery(q: string): string | null {
  const words = q
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  if (!words.length) return null;
  return words.map((w, i) => (i === words.length - 1 ? `'${w}':*` : `'${w}'`)).join(' & ');
}

export function clampLimit(limit: unknown): number {
  const n = Math.trunc(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return SEARCH_LIMIT.default;
  return Math.min(n, SEARCH_LIMIT.max);
}

interface Row {
  id: string;
  type: string;
  module: string;
  title: string;
  snippet: string | null;
  updated_at: string | Date;
}

/**
 * The read rules over index candidates, as CTEs ending in `readable`: `from` is a relation of (id, score); every candidate
 * row is read once — deletion, enabled modules, types ($2, $3) — and the audience rule (`visibleSql`, actor $1) checks each
 * distinct root of visibility once (`roots`) rather than once per row: a thousand candidates of a room share one root.
 */
const readableSql = (from: string) => `cand as materialized (
             select e.id, e.type, e.module, e.title, e.search_text, e.updated_at, e.audience, e.acl_ref, c.score
             from ${from} c join core.entity e on e.id = c.id
             where e.deleted_at is null and ${modulesSql('$2', 'e.')} and ($3::text[] is null or e.type = any($3)) and ${derivedSql('$1', 'e.')}
           ),
           roots as materialized (
             select r.id as root_id from (select distinct acl_ref as id from cand where acl_ref is not null) r
             where ${visibleSql('$1', 'null::uuid[]', 'r.id')}
           ),
           readable as (select * from cand where ${visibleSql('$1', 'cand.audience', 'cand.acl_ref', 'roots')})`;

const toHit = (r: Row): SearchHit => ({ id: r.id, type: r.type, module: r.module, title: r.title, snippet: r.snippet || null, updatedAt: new Date(r.updated_at).toISOString() });

export async function search(k: Kernel, tenantId: string, actorId: string, req: SearchRequest): Promise<SearchHit[]> {
  const raw = req.q.normalize('NFC').trim().slice(0, 200);
  const tsq = toTsQuery(raw);
  if (!tsq) return [];
  const limit = clampLimit(req.limit);
  const types = req.types?.filter(Boolean).length ? req.types.filter(Boolean) : null;

  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);

    const rerank = Math.max(limit * RERANK_FACTOR, RERANK_MIN);
    const pass = async (cap: number | null) => {
      const rows = (
        await tx.query(
          `with q as (select to_tsquery('simple', core.search_norm($4)) as tsq, core.search_norm($5) as raw),
           c as materialized (select m.id, m.rank as score from q, core.search_matches(q.tsq, $8) m),
           ${readableSql('c')},
           ranked as (select * from readable order by score desc, updated_at desc, id limit $7),
           top as (
             select ranked.*, ranked.score + public.similarity(core.search_norm(ranked.title), q.raw) as total
             from ranked, q
             order by total desc, ranked.updated_at desc, ranked.id
             limit $6
           )
           select top.id, top.type, top.module, top.title, top.updated_at, (select count(*) from c)::int as matched,
                  case when top.search_text = '' then null
                       else ts_headline('simple', top.search_text, q.tsq, 'MaxWords=14, MinWords=5, MaxFragments=1, StartSel="", StopSel=""') end as snippet
           from q left join top on true
           order by top.total desc nulls last, top.updated_at desc, top.id`,
          [actorId, enabled, types, tsq, raw, limit, rerank, cap],
        )
      ).rows as Array<Row & { matched: number }>;
      return { hits: rows.filter((r) => r.id !== null), matched: rows[0]?.matched ?? 0 };
    };
    // The best `CANDIDATES` matches by text rank first; only when they were cut and too few of them are the caller's to
    // read does the search look at every match (a word in every message of the space, mostly in rooms the caller is not in).
    let first = await pass(CANDIDATES);
    if (first.hits.length < limit && first.matched >= CANDIDATES) first = await pass(null);
    const fts = first.hits;
    if (fts.length >= limit || raw.length < 3) return fts.map(toHit);

    // Fallback: typos and fragments the lexemes do not match, by title only (GIN gin_trgm_ops on core.entity.title).
    await tx.query(`select set_config('pg_trgm.word_similarity_threshold', $1, true)`, [String(TRIGRAM_THRESHOLD)]);
    const trgm = (
      await tx.query(
        `with c as materialized (select m.id, m.similarity as score from core.title_matches($4, $7) m),
         ${readableSql('c')}
         select id, type, module, title, updated_at, null as snippet from readable
         where not (id = any($5::uuid[]))
         order by score desc, updated_at desc, id
         limit $6`,
        [actorId, enabled, types, raw.toLowerCase(), fts.map((r) => r.id), limit - fts.length, CANDIDATES],
      )
    ).rows as Row[];
    return [...fts, ...trgm].map(toHit);
  }, req.modules);
}
