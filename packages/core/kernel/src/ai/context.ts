/**
 * Context service (ADR 0016 §4, [[ai-layer]] component 1): what the model may know for one request. Not the whole
 * bootstrap — the objects the request text finds through search (ADR 0016 §2), the objects the person has open or
 * selected, and who is asking where. Everything is read in the CALLER's rights (ADR 0011 §1: personal context): the same
 * tenant RLS and `visibleSql` predicate as bootstrap and search, no system reads. Budget: ≤ 8 000 tokens and ≤ 20
 * candidates by default; the cut is deterministic (members, focus, then candidates in rank order, until the next one
 * does not fit).
 *
 * Viewers (ADR 0018 §4, ADR 0011 §2): a result several people will see (an answer in a discussion) is built for all of
 * them — an object enters the context only if EVERY viewer may read it (`viewersSql`: the same `visibleSql` rule, once per
 * viewer). Personal context is `[caller]`, which is exactly the caller's rights. The search itself runs in the caller's
 * rights (a superset of the intersection) and its hits are then narrowed to the viewers.
 */
import { as, CORE_ROLE } from '../db.ts';
import { KolesError, memberSql, modulesSql, visibleSql, type Kernel } from '../kernel.ts';
import { AUDIENCE_MEMBERS } from '../system.ts';
import { derivedSql, INBOX_TYPE } from '../inbox.ts';
import { search, SEARCH_LIMIT } from '../search.ts';
import { auditReads, fieldLens, typeDef, type FieldClasses } from '../fields.ts';
import type { AiContext, AiContextItem } from './providers.ts';

export interface AiLimits {
  /** Token budget of the context (~4 characters per token). */
  contextTokens: number;
  /** Objects found by search at most. */
  candidates: number;
  /** Steps of one plan at most. */
  maxSteps: number;
}

export const AI_LIMITS: AiLimits = { contextTokens: 8000, candidates: 20, maxSteps: 20 };

const positive = (v: string | undefined, dflt: number) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/** KOLES_AI_CONTEXT_TOKENS (8000), KOLES_AI_CONTEXT_CANDIDATES (20), KOLES_AI_MAX_STEPS (20, never above 20 — ADR 0016 §4). */
export function aiLimitsFromEnv(env: Record<string, string | undefined> = process.env): AiLimits {
  return {
    contextTokens: positive(env.KOLES_AI_CONTEXT_TOKENS, AI_LIMITS.contextTokens),
    candidates: positive(env.KOLES_AI_CONTEXT_CANDIDATES, AI_LIMITS.candidates),
    maxSteps: Math.min(positive(env.KOLES_AI_MAX_STEPS, AI_LIMITS.maxSteps), AI_LIMITS.maxSteps),
  };
}

export const tokensOf = (v: unknown) => Math.ceil(JSON.stringify(v).length / 4);

const MAX_FOCUS = 20;
const MAX_MEMBERS = 50;
const MAX_FIELD = 200;
const MAX_FIELDS = 12;
const MAX_QUERIES = 6;

const STOP = new Set(
  'the and for with from into that this then than task tasks todo note notes create add make new please about when what have has need some tomorrow today next week break down split done complete close mark remind '
    .concat('для это что как чтобы или создай создать добавь добавить задачу задачи задача заметку заметка сделай нужно надо завтра сегодня послезавтра разбей закрой через неделе')
    .split(/\s+/),
);

/** Search queries for a request: the whole text first, then its content words (longest first). */
export function candidateQueries(text: string): string[] {
  const whole = text.replace(/\s+/g, ' ').trim().slice(0, 200);
  const words = [
    ...new Set(
      text
        .normalize('NFC')
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)),
    ),
  ].toSorted((a, b) => b.length - a.length || a.localeCompare(b));
  return [...(whole ? [whole] : []), ...words.slice(0, MAX_QUERIES)];
}

/** References, dates and status (`projectId`, `assigneeId`, `dueOn`, `status`): what a question about an object needs next to its headline. */
const KEY_FIRST = /(?:Id|On|At)$|^(?:status|category|state)$/;

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The order a type's snapshot fields are offered to the model in (D63), deterministic and independent of jsonb's key order:
 * 1. the type's headline — its `searchable` fields as the manifest declares them;
 * 2. references, dates and status (`KEY_FIRST`), by name;
 * 3. the fields the type classes above `public` (`entities.<type>.fields` under the admin's overrides), as declared — only
 *    the ones the viewers may read are still in the snapshot here (`cutFields`);
 * 4. the rest, by name.
 */
export function fieldOrder(keys: readonly string[], headline: readonly string[] = [], classed: readonly string[] = []): string[] {
  const out: string[] = [];
  const take = (fs: Iterable<string>) => {
    for (const f of fs) if (keys.includes(f) && !out.includes(f)) out.push(f);
  };
  const sorted = keys.toSorted(byName);
  take(headline);
  take(sorted.filter((k) => KEY_FIRST.test(k)));
  take(classed);
  take(sorted);
  return out;
}

/**
 * The snapshot fields that go to the model (D63): in `fieldOrder`, at most MAX_FIELDS of them. A string longer than MAX_FIELD
 * characters is cut; a structured value (array, object) goes as it is when its JSON is at most MAX_FIELD characters and is
 * left out otherwise — never cut into broken JSON. `data.title` equal to the object's title is not repeated (the item has it).
 */
function pickData(data: Record<string, unknown> | null | undefined, title = '', headline: readonly string[] = [], classed: readonly string[] = []): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  const src = data ?? {};
  for (const k of fieldOrder(Object.keys(src), headline, classed)) {
    if (Object.keys(out).length >= MAX_FIELDS) break;
    const v = src[k];
    if (k === 'title' && v === title) continue;
    if (typeof v === 'string') out[k] = v.length > MAX_FIELD ? `${v.slice(0, MAX_FIELD)}…` : v;
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (typeof v === 'object' && JSON.stringify(v).length <= MAX_FIELD) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

interface Row {
  id: string;
  type: string;
  title: string;
  state: string;
  data: Record<string, unknown>;
  class_audience?: unknown;
}

/**
 * A message (ADR 0018 §2) is a candidate like any entity — found by the search in the caller's rights, a deleted one never
 * (its text left the index with it) — and carries what makes it citable: its text, who wrote it, when, and the object
 * or discussion it belongs to. Counters and reaction summaries stay out of the budget.
 */
export const MESSAGE_FIELDS = ['body', 'authorId', 'createdAt', 'editedAt', 'subjectId', 'discussionId', 'parentId', 'source'] as const;
const dataOf = (r: Row) => (r.type === 'core.message' ? Object.fromEntries(MESSAGE_FIELDS.filter((f) => Object.hasOwn(r.data ?? {}, f)).map((f) => [f, r.data[f]])) : r.data);

function toItem(k: Kernel, classes: FieldClasses | null, r: Row, snippet?: string | null): AiContextItem {
  const data = pickData(dataOf(r), r.title, typeDef(k, r.type)?.searchable, classes ? [...classes.of(r.type).keys()] : []);
  return {
    id: r.id,
    type: r.type,
    title: r.title.length > MAX_FIELD ? `${r.title.slice(0, MAX_FIELD)}…` : r.title,
    state: r.state,
    ...(data && { data }),
    ...(snippet && { snippet }),
  };
}

/**
 * “Every viewer may read the entity”, over `core.entity` aliased `alias` and the uuid[] bind `viewers` — `visibleSql` for a
 * SET of subjects, in one pass (ADR 0011: the intersection as fast as one subject): the entity's own audience, or its root's
 * (`acl_ref`, ADR 0018 §1), must contain every viewer (`<@`), `null` = the whole space; a derived inbox item is also only as
 * visible as its subject to each of them (ADR 0018 §3). With one viewer it is exactly `visibleSql(viewer)` — the test
 * `ai-v1.test.ts` compares the two over every entity.
 */
export function viewersSql(viewers: string, alias = 'e.'): string {
  const v = `${viewers}::uuid[]`;
  // The members marker (ADR 0019 §1) admits every viewer who is a member but not a guest; the rest — guests and anyone not
  // in the space — must be listed. Those are read once per query (the subquery does not depend on the row: an InitPlan).
  const unmarked = `(select coalesce(array_agg(vg.id), '{}'::uuid[]) from unnest(${v}) as vg(id) where not ${memberSql('vg.id')})`;
  const all = (aud: string) => `(${aud} is null or ${v} <@ ${aud} or ('${AUDIENCE_MEMBERS}'::uuid = any(${aud}) and ${unmarked} <@ ${aud}))`;
  return `((case when ${alias}acl_ref is null then ${all(`${alias}audience`)}
      else exists (select 1 from (select id as vroot_id, audience as vroot_audience, deleted_at as vroot_deleted from core.entity) vroot
        where vroot.vroot_id = ${alias}acl_ref and vroot.vroot_deleted is null and ${all('vroot.vroot_audience')}) end)
    and (${alias}type <> '${INBOX_TYPE}' or not exists (select 1 from unnest(${v}) as vw(id) where not ${derivedSql('vw.id', alias)})))`;
}

/**
 * At most this many viewers per request. More is refused, never cut: dropping a viewer would widen the intersection and
 * let the answer show someone what they may not read.
 */
export const MAX_VIEWERS = 5000;

export interface ContextRequest {
  tenantId: string;
  actorId: string;
  text: string;
  /**
   * Everyone who will see the result (ADR 0018 §4). Default — the caller alone (personal context). The caller is always
   * one of them; ids that are not members of the space are refused.
   */
  viewers?: string[];
  /** Entity ids the person has open or selected; unreadable ones are dropped silently. */
  focus?: string[];
  today: string;
}

export async function buildContext(k: Kernel, req: ContextRequest, limits: AiLimits = AI_LIMITS): Promise<AiContext> {
  const focusIds = [...new Set(req.focus ?? [])].slice(0, MAX_FOCUS);
  const viewers = [...new Set([req.actorId, ...(req.viewers ?? [])])];
  if (viewers.length > MAX_VIEWERS) throw new KolesError('bad_input', `at most ${MAX_VIEWERS} viewers`);
  const shared = viewers.length > 1;
  const base = await k.db.tx(req.tenantId, req.actorId, async (tx) => {
    const role = await k.roleOf(tx, req.actorId);
    if (!role) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const tenant = (await tx.query(`select name, kind from core.tenant where id = $1`, [req.tenantId])).rows[0] as { name: string; kind: string };
    const members = (await tx.query(`select a.id, a.name, m.role from core.membership m join core.account a on a.id = m.account_id order by a.name, a.id`)).rows as Array<{ id: string; name: string; role: string }>;
    // Every viewer is a member of the space; a stranger is refused, never ignored (ignoring would widen the intersection).
    const strangers = viewers.filter((v) => !members.some((m) => m.id === v));
    if (strangers.length) throw new KolesError('bad_input', 'every viewer must be a member of this space', { strangers });
    const focus = focusIds.length
      ? ((await tx.query(`select id, type, title, state, data, class_audience from core.entity e where id = any($1::uuid[]) and deleted_at is null and ${modulesSql('$2')} and ${viewersSql('$3')}`, [focusIds, enabled, viewers]))
          .rows as Row[])
      : [];
    return { tenant, members, role, focus: focusIds.flatMap((id) => focus.filter((f) => f.id === id)) };
  });

  // Candidates: search in the caller's rights (tenant RLS + enabled modules + audience), best first, whole text then words;
  // each query's hits narrowed to what every viewer may read.
  const seen = new Set(base.focus.map((f) => f.id));
  const hits: Array<{ id: string; snippet: string | null }> = [];
  const rows: Row[] = [];
  for (const q of candidateQueries(req.text)) {
    if (hits.length >= limits.candidates) break;
    const narrowed = async (limit: number) => {
      const all = await search(k, req.tenantId, req.actorId, { q, limit });
      const found = all.filter((h) => !seen.has(h.id));
      const readable = found.length
        ? await k.db.tx(req.tenantId, req.actorId, async (tx) => {
            const enabled = [...(await k.enabledModules(tx))];
            await as(tx, CORE_ROLE);
            return (
              await tx.query(`select id, type, title, state, data, class_audience from core.entity e where id = any($1::uuid[]) and deleted_at is null and ${modulesSql('$2')} and ${viewersSql('$3')}`, [
                found.map((h) => h.id),
                enabled,
                viewers,
              ])
            ).rows as Row[];
          })
        : [];
      return { found, readable, full: all.length >= limit };
    };
    // Shared: when the narrowing left too few of a full page, the query looks further once (the search's maximum).
    let { found, readable, full } = await narrowed(limits.candidates);
    if (shared && full && readable.length < found.length && hits.length + readable.length < limits.candidates && limits.candidates < SEARCH_LIMIT.max) ({ found, readable } = await narrowed(SEARCH_LIMIT.max));
    for (const h of found) seen.add(h.id);
    for (const h of found) {
      if (hits.length >= limits.candidates) break;
      const r = readable.find((x) => x.id === h.id);
      if (!r) continue;
      hits.push({ id: h.id, snippet: h.snippet });
      rows.push(r);
    }
  }
  const classes = await cutFields(k, req.tenantId, req.actorId, viewers, [...base.focus, ...rows]);
  const candidates = hits.flatMap((h) => rows.filter((r) => r.id === h.id).map((r) => toItem(k, classes, r, h.snippet)));

  // Budget, deterministic: header, then focus, then candidates in rank order; stop at the first item that does not fit.
  const me = base.members.find((m) => m.id === req.actorId);
  const ctx: AiContext = {
    today: req.today,
    space: { name: base.tenant.name, kind: base.tenant.kind },
    user: { id: req.actorId, name: me?.name ?? '', role: base.role },
    members: base.members.slice(0, MAX_MEMBERS).map((m) => ({ id: m.id, name: m.name, role: m.role })),
    focus: [],
    candidates: [],
    tokens: 0,
    truncated: base.members.length > MAX_MEMBERS,
    ...(shared && { viewers }),
  };
  const RESERVE = 2; // the `tokens` counter itself
  let used = tokensOf(ctx) + RESERVE;
  while (used > limits.contextTokens && ctx.members.length) {
    ctx.members.pop();
    ctx.truncated = true;
    used = tokensOf(ctx) + RESERVE;
  }
  let full = false;
  const add = (list: AiContextItem[], item: AiContextItem) => {
    const cost = tokensOf(item) + 1;
    if (full || used + cost > limits.contextTokens) {
      full = true;
      ctx.truncated = true;
      return;
    }
    list.push(item);
    used += cost;
  };
  for (const f of base.focus) add(ctx.focus, toItem(k, classes, f));
  for (const c of candidates) add(ctx.candidates, c);
  ctx.tokens = tokensOf(ctx);
  if (classes) await auditSent(k, req.tenantId, req.actorId, viewers, classes, [...ctx.focus, ...ctx.candidates]);
  return ctx;
}

/**
 * Field classes in the context (ADR 0018 §5, D63), in place: `restricted` fields never enter it — personal or shared, the
 * AI does not read them for a context, so there is nothing to audit for them; a `personal` field stays only when every
 * viewer is in its class audience (one viewer: the caller alone). Returns the space's classes when a row's type hides
 * something (the audit of what was sent needs them), else null.
 */
async function cutFields(k: Kernel, tenantId: string, actorId: string, viewers: string[], rows: Row[]): Promise<FieldClasses | null> {
  if (!rows.length) return null;
  return k.db.tx(tenantId, actorId, async (tx) => {
    const lens = await fieldLens(k, tx, viewers);
    let hides = false;
    for (const r of rows) {
      if (lens.classes.hides(r.type)) {
        hides = true;
        r.data = lens.shared(r.type, r.data, r.class_audience, viewers);
      }
      delete r.class_audience;
    }
    return hides ? lens.classes : null;
  });
}

/**
 * The audit of the AI's reads (D63): only the non-public fields that went to the model — after the choice of fields
 * (`pickData`) and the budget — one row per object with exactly those fields, channel `ai`, for every viewer (each one sees
 * the result); a repeat by the same session within 15 minutes writes none (`auditReads`).
 */
async function auditSent(k: Kernel, tenantId: string, actorId: string, viewers: string[], classes: FieldClasses, items: AiContextItem[]): Promise<void> {
  const reads = items.flatMap((i) => {
    const fields = Object.keys(i.data ?? {}).filter((f) => classes.classOf(i.type, f) !== 'public');
    return fields.length ? [{ entityId: i.id, fields }] : [];
  });
  if (!reads.length) return;
  await k.db.tx(tenantId, actorId, async (tx) => {
    for (const v of viewers) await auditReads(tx, tenantId, v, reads, 'ai', null);
  });
}

/**
 * The viewers of a result shown on an object (ADR 0018 §4): every member of the space who may read it — for a discussion
 * its audience with guests, through its object for a bound one; `audience = null` → every member. The caller must read it
 * too (else `not_found`, as for any object they cannot see).
 */
export async function viewersOf(k: Kernel, tenantId: string, actorId: string, entityId: string): Promise<string[]> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    const seen = (await tx.query(`select 1 from core.entity e where id = $1 and deleted_at is null and ${modulesSql('$2')} and ${visibleSql('$3')}`, [entityId, enabled, actorId])).rowCount;
    if (!seen) throw new KolesError('not_found', 'not found');
    const rows = (
      await tx.query(`select m.account_id from core.membership m, core.entity e where e.id = $1 and ${visibleSql('m.account_id', 'e.audience')} order by m.account_id`, [entityId])
    ).rows as Array<{ account_id: string }>;
    const out = rows.map((r) => r.account_id);
    return out.includes(actorId) ? out : [actorId, ...out];
  });
}
