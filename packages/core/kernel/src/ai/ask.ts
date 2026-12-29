/**
 * Answer with citations (ADR 0018 §4, [[ai-layer]] AI v1): `POST /v1/ai/ask { question, scope?, shared }`.
 *
 *   viewers   personal — the caller; shared — everyone who reads the scope (a discussion: its audience with guests, through
 *             its object when bound), ADR 0011 §2. The context holds only what EVERY viewer may read (context.ts).
 *   evidence  the context's objects and messages, numbered: candidates come from the core's search (FTS in the rights —
 *             not a separate index), the scope first. AI output and `@ai` questions are never evidence.
 *   answer    the provider answers from the evidence only (FakeProvider: `localAnswer`, deterministic — one state of the
 *             graph and one question → one answer); the server keeps a citation only if it names a piece of evidence and
 *             its quote is that evidence's own words, renumbers the markers, and an answer without a single citation is
 *             returned as “not found”, never as a claim.
 *   catch-up  “what happened here / catch me up” with a discussion in scope is answered by the catch-up (catchup.ts) of
 *             that discussion in the same viewers' rights.
 *   post      `@ai` in a discussion (D52, ADR 0018 §4, ADR 0011 §2–4): `POST /v1/ai/ask { post: true, discussionId, messageId }`
 *             — the question is the caller's own `@ai` message; the answer is shared (every reader of the discussion is a
 *             viewer) and the server itself posts it, once, as a message of the caller with `source: 'ai'` (a client's
 *             `/v1/commands` never sets that mark), plus a `core.related {kind: 'ai_answer'}` from the answer to the question
 *             carrying the badge, the notice's viewers and the checked citations. One command transaction with an id
 *             derived from the question: a repeat (a retry, a second tab) returns the answer already posted.
 */
import { createHash } from 'node:crypto';
import { KolesError, modulesSql, visibleSql, type Kernel } from '../kernel.ts';
import { as, CORE_ROLE } from '../db.ts';
import { AI_LIMITS, buildContext, viewersOf, viewersSql, type AiLimits } from './context.ts';
import { bestSentence, clip, firstName, plain, words } from './parse.ts';
import { catchupOf } from './catchup.ts';
import type { AiAskRequest, AiAskResult, AiContext, AiContextItem, AiEvidence, AiProvider, AiUsage } from './providers.ts';

/** A reference of an answer to where a fact comes from (ADR 0018 §4, “цитата”). */
export interface Citation {
  /** The object to open: the cited entity, or — for a message — its discussion's object (or the discussion itself). */
  entityId: string;
  /** The cited message, when the fact is a message. */
  messageId?: string;
  /** Type and title of what is cited (a message: `core.message` and its discussion's title) — for the chip. */
  type: string;
  title: string;
  /** The words the fact is taken from, verbatim. */
  quote: string;
}

export interface Answer {
  /** Markdown-ish text; `[n]` marks citation n (1-based, in `citations` order). */
  answer: string;
  citations: Citation[];
  /** False: nothing the viewers may read answers the question — `answer` says so and cites nothing. */
  found: boolean;
  /** Who answered: the provider's name (`fake` / `anthropic`) — the source badge (D32). */
  source: string;
  model: string;
  /** Shared context: the answer is for everyone who reads the scope (the notice of ADR 0011 §3 goes with it). */
  shared: boolean;
  viewers: number;
  usage: AiUsage;
  context: { focus: number; candidates: number; tokens: number; truncated: boolean };
}

export interface AskRequest {
  tenantId: string;
  actorId: string;
  question: string;
  /** Where the question is asked: a discussion or an object. Required for a shared answer (its readers are the viewers). */
  scope?: string;
  /** The answer will be seen by everyone who reads the scope (`@ai` in a channel), not only the caller. */
  shared?: boolean;
  today?: string;
}

export const QUESTION_MAX = 2000;
/** Pieces of evidence an answer draws on at most (the prototype's six). */
const MAX_PICKED = 6;
const SUMMARY_RE = /(?:^|[^\p{L}])(summar\w*|catch me up|recap|what happened|what'?s new|что нового|что было|что произошло|сводк\w*|перескажи)(?=$|[^\p{L}])/iu;
const DECISION_Q = /(?:^|[^\p{L}])(decid\w*|decision\w*|agree\w*|settle\w*|choose|chose|pick\w*|решил\w*|решени\w*|договорил\w*)(?=$|[^\p{L}])/iu;
const TASK_Q = /(?:^|[^\p{L}])(task\w*|who (?:is|owns)|owner|assigned|working on|status|due|deadline|todo|задач\w*|кто делает|срок\w*|дедлайн\w*)(?=$|[^\p{L}])/iu;

const serverToday = () => new Date().toISOString().slice(0, 10);
const NOT_TYPES = new Set(['core.discussion', 'core.inbox_item']);
const AI_QUESTION = /(^|\s)@ai(?=$|[^\p{L}\p{N}_])/iu;
/** `@ai` and its punctuation, everywhere in a message: what is left is the question. */
const AI_CALL = /(^|\s)@ai(?=$|[^\p{L}\p{N}_])[:,]?/giu;

/** “Task”, “Message”, “Project” — a type's last segment, readable. */
export const typeLabel = (type: string) => {
  const last = type.split('.').at(-1) ?? type;
  const t = last.replaceAll('_', ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/** Evidence from the context: focus first, then candidates in rank order; discussions, inbox items and AI output out. */
async function evidenceOf(k: Kernel, tenantId: string, actorId: string, ctx: AiContext, scopeDiscussion: string | null): Promise<Array<AiEvidence & { item: AiContextItem }>> {
  const items = [...ctx.focus, ...ctx.candidates].filter((i) => !NOT_TYPES.has(i.type));
  const usable = items.filter((i) => i.type !== 'core.message' || (i.data?.source !== 'ai' && typeof i.data?.body === 'string' && i.data.body.trim() && !AI_QUESTION.test(i.data.body)));
  // Where a message was said: its discussion's title, read in the same viewers' rights as the message itself.
  const discussions = [...new Set(usable.flatMap((i) => (i.type === 'core.message' && typeof i.data?.discussionId === 'string' ? [i.data.discussionId] : [])))];
  const titles = new Map<string, string>();
  if (discussions.length) {
    const viewers = ctx.viewers ?? [actorId];
    const rows = await k.db.tx(tenantId, actorId, async (tx) => {
      const enabled = [...(await k.enabledModules(tx))];
      await as(tx, CORE_ROLE);
      return (await tx.query(`select id, title from core.entity e where id = any($1::uuid[]) and deleted_at is null and ${modulesSql('$2')} and ${viewersSql('$3')}`, [discussions, enabled, viewers])).rows as Array<{ id: string; title: string }>;
    });
    for (const r of rows) titles.set(r.id, r.title);
  }
  const name = (id: unknown) => ctx.members.find((m) => m.id === id)?.name;
  return usable.map((item, i) => {
    const n = i + 1;
    if (item.type === 'core.message') {
      const d = item.data!;
      return {
        n,
        id: item.id,
        type: item.type,
        title: titles.get(d.discussionId as string) ?? 'a discussion',
        text: plain(String(d.body)),
        authorName: (d.authorName as string | null) ?? name(d.authorId) ?? 'Someone',
        createdAt: typeof d.createdAt === 'string' ? d.createdAt.slice(0, 10) : undefined,
        where: titles.get(d.discussionId as string),
        ...(scopeDiscussion && d.discussionId === scopeDiscussion && { inScope: true }),
        item,
      };
    }
    const snippet = item.snippet && !item.title.includes(item.snippet) ? ` ${item.snippet}` : '';
    const transcript = typeof item.data?.transcript === 'string' ? ` ${item.data.transcript}` : '';
    return { n, id: item.id, type: item.type, title: item.title, text: plain(`${item.title}.${snippet}${transcript}`), ...(item.data && { data: item.data }), item };
  });
}

/* ------------------------------------------------------------------ the deterministic engine (FakeProvider.ask) */

/** One line about a piece of evidence, with its marker. */
function lineOf(e: AiEvidence, q: readonly string[], ctx: AiContext, marker: string): string {
  if (e.type === 'core.message') return `${firstName(e.authorName)} in “${e.where ?? e.title}”${e.createdAt ? ` (${e.createdAt})` : ''}: “${bestSentence(e.text, q)}” ${marker}`;
  const d = e.data ?? {};
  const facts: string[] = [];
  const who = typeof d.assigneeId === 'string' ? ctx.members.find((m) => m.id === d.assigneeId)?.name : undefined;
  if (who) facts.push(firstName(who));
  else if (e.type.endsWith('.task')) facts.push('unassigned');
  if (typeof d.status === 'string') facts.push(d.status.toLowerCase());
  else if (typeof d.category === 'string') facts.push(d.category.toLowerCase());
  if (typeof d.dueOn === 'string') facts.push(`due ${d.dueOn}`);
  const key = typeof d.key === 'string' ? `${d.key} ` : '';
  return `${typeLabel(e.type)} ${key}“${clip(e.title, 120)}”${facts.length ? ` — ${facts.join(', ')}` : ''} ${marker}`;
}

/**
 * Port of the prototype's Q&A (`ai/local.ts` qa) over the core's search instead of BM25: the evidence is already ranked
 * by the search; a piece counts only if it shares a content word with the question, weighted by rank, by what the question
 * asks for (a decision, a task) and by being said where the question is asked. The best one leads; those within 45 % of it
 * follow as “Related”, six at most.
 */
export function localAnswer(req: AiAskRequest): AiAskResult {
  const q = words(req.question);
  const usage = { inputTokens: Math.ceil((req.question.length + JSON.stringify(req.evidence).length) / 4), outputTokens: 0 };
  if (!q.length) return { answer: '', citations: [], usage };
  const qs = new Set(q);
  const wantsDecision = DECISION_Q.test(req.question);
  const wantsTask = TASK_Q.test(req.question);
  const focus = new Set(req.context.focus.map((f) => f.id));
  const rank = new Map(req.context.candidates.map((c, i) => [c.id, i]));
  const scored = req.evidence
    .map((e) => {
      const own = new Set(words(e.type === 'core.message' ? e.text : `${e.title} ${e.title} ${e.text}`));
      const overlap = [...qs].filter((w) => own.has(w)).length;
      if (!overlap) return { e, s: 0 };
      // The search's order: what is open weighs fully, then each next hit a little less.
      let s = overlap * (focus.has(e.id) ? 1 : 1 / (1 + 0.15 * (rank.get(e.id) ?? 0)));
      if (/decision/.test(e.type) || (e.type === 'core.message' && /(?:^|\s)(decided|agreed|решили|договорились)\b/i.test(e.text))) s *= wantsDecision ? 2.2 : 1.1;
      if (e.type.endsWith('.task')) s *= wantsTask ? 1.8 : 1.1;
      if (e.inScope) s *= 1.15;
      if (e.type === 'core.message' && words(e.text).length < 4) s *= 0.5; // “Agreed.” is rarely the answer
      return { e, s };
    })
    .filter((x) => x.s > 0)
    .toSorted((a, b) => b.s - a.s || a.e.n - b.e.n);
  if (!scored.length) return { answer: '', citations: [], usage };
  const cutoff = scored[0]!.s * 0.45;
  const picked = scored.filter((x) => x.s >= cutoff).slice(0, MAX_PICKED);
  const [lead, ...rest] = picked.map((p) => p.e);
  const answer = rest.length ? `${lineOf(lead!, q, req.context, `[${lead!.n}]`)}\n\nRelated:\n${rest.map((e) => `- ${lineOf(e, q, req.context, `[${e.n}]`)}`).join('\n')}` : lineOf(lead!, q, req.context, `[${lead!.n}]`);
  return { answer, citations: picked.map((p) => ({ source: p.e.n, quote: bestSentence(p.e.text, q) })), usage: { ...usage, outputTokens: Math.ceil(answer.length / 4) } };
}

/* ------------------------------------------------------------------ the server's check of any provider's answer */

const norm = (s: string) => s.normalize('NFC').replace(/[“”«»"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Citations of an existing piece of evidence with its own words only, renumbered 1…n in order; the answer's markers follow (a dropped one's marker goes). */
export function checkCitations(out: AiAskResult, evidence: ReadonlyArray<AiEvidence & { item: AiContextItem }>, question: string): { answer: string; citations: Citation[] } {
  const q = words(question);
  const order: number[] = [];
  const citations: Citation[] = [];
  for (const c of out.citations) {
    const e = evidence.find((x) => x.n === c.source);
    if (!e || order.includes(e.n)) continue;
    // A quote must be the source's own words; one that is not is an invented fact and takes its citation with it. No quote
    // at all → the source's sentence closest to the question.
    if (c.quote.trim() && !norm(e.text).includes(norm(c.quote))) continue;
    const quote = c.quote.trim() ? clip(c.quote.replace(/\s+/g, ' ').trim(), 300) : bestSentence(e.text, q);
    order.push(e.n);
    const d = e.item.data ?? {};
    citations.push(
      e.type === 'core.message'
        ? { entityId: String(d.subjectId ?? d.discussionId), messageId: e.id, type: e.type, title: e.where ?? e.title, quote }
        : { entityId: e.id, type: e.type, title: e.title, quote },
    );
  }
  const answer = out.answer
    .replace(/\[(\d+)\]/g, (_m, n: string) => {
      const i = order.indexOf(Number(n));
      return i < 0 ? '' : `[${i + 1}]`;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { answer, citations };
}

/* ------------------------------------------------------------------ ask */

async function scopeOf(k: Kernel, tenantId: string, actorId: string, scope: string): Promise<{ type: string; discussionId: string | null }> {
  return k.db.tx(tenantId, actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    const e = (await tx.query(`select type from core.entity where id = $1`, [scope])).rows[0] as { type: string } | undefined;
    if (!e) throw new KolesError('not_found', 'not found');
    if (e.type === 'core.discussion') return { type: e.type, discussionId: scope };
    const d = (await tx.query(`select id from core.discussion where subject_id = $1 and archived_at is null`, [scope])).rows[0] as { id: string } | undefined;
    return { type: e.type, discussionId: d?.id ?? null };
  });
}

/** Midnight (UTC) `back` days before the calendar day `d`. */
const dayBefore = (d: string, back: number) => new Date(Date.parse(`${d}T00:00:00Z`) - back * 86_400_000).toISOString();

/** Since when “what happened” looks: “today”, “yesterday”, “this week”, a weekday; three days by default. */
function sinceOf(question: string, today: string): string {
  const day = dayBefore;
  if (/\b(today|сегодня)\b/iu.test(question)) return day(today, 0);
  if (/\b(yesterday|вчера)\b/iu.test(question)) return day(today, 1);
  if (/\b(week|недел)/iu.test(question)) return day(today, 7);
  const WD = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const wd = WD.findIndex((d) => new RegExp(`\\b${d}`, 'i').test(question));
  if (wd >= 0) {
    const cur = new Date(`${today}T00:00:00Z`).getUTCDay();
    return day(today, (cur - wd + 7) % 7 || 7);
  }
  return day(today, 3);
}

export async function askFor(k: Kernel, ai: AiProvider, req: AskRequest, limits: AiLimits = AI_LIMITS): Promise<Answer> {
  const question = req.question.trim();
  if (!question) throw new KolesError('bad_input', 'ask a question');
  if (question.length > QUESTION_MAX) throw new KolesError('bad_input', `a question is at most ${QUESTION_MAX} characters`);
  if (req.shared && !req.scope) throw new KolesError('bad_input', 'a shared answer needs a scope: the discussion or object its readers see');
  const today = req.today ?? serverToday();
  // Viewers first: a scope the caller cannot read is `not_found` before anything else is looked at.
  const readers = req.scope ? await viewersOf(k, req.tenantId, req.actorId, req.scope) : [req.actorId];
  const viewers = req.shared ? readers : [req.actorId];
  const scope = req.scope ? await scopeOf(k, req.tenantId, req.actorId, req.scope) : null;
  const shared = viewers.length > 1;

  if (scope?.discussionId && SUMMARY_RE.test(question)) {
    const c = await catchupOf(k, ai, { tenantId: req.tenantId, actorId: req.actorId, discussionId: scope.discussionId, since: sinceOf(question, today), viewers, includeMine: true });
    return {
      answer: c.summary,
      citations: c.citations,
      found: c.citations.length > 0,
      source: c.source,
      model: c.model,
      shared,
      viewers: viewers.length,
      usage: c.usage,
      context: { focus: 1, candidates: c.points.length, tokens: 0, truncated: false },
    };
  }

  const context = await buildContext(k, { tenantId: req.tenantId, actorId: req.actorId, text: question, focus: req.scope ? [req.scope] : [], viewers, today }, limits);
  const evidence = await evidenceOf(k, req.tenantId, req.actorId, context, scope?.discussionId ?? null);
  const bare = evidence.map(({ item: _item, ...e }) => e);
  const out = ai.ask ? await ai.ask({ question, context, evidence: bare }) : localAnswer({ question, context, evidence: bare });
  const checked = checkCitations(out, evidence, question);
  const found = checked.citations.length > 0 && !!checked.answer;
  const who = shared ? 'everyone here' : 'you';
  return {
    answer: found ? checked.answer : `I couldn’t find anything about “${clip(question, 80)}” that ${who} can access. Try other words, or name the object.`,
    citations: found ? checked.citations : [],
    found,
    source: ai.ask ? ai.name : 'fake',
    model: ai.ask ? ai.model : 'fake-1',
    shared,
    viewers: viewers.length,
    usage: out.usage,
    context: { focus: context.focus.length, candidates: context.candidates.length, tokens: context.tokens, truncated: context.truncated },
  };
}

/* ------------------------------------------------------------------ `@ai` in a discussion: the answer posted (D52) */

export interface PostAnswerRequest {
  tenantId: string;
  actorId: string;
  /** Where the `@ai` message is. */
  discussionId: string;
  /** The caller's own `@ai` message: its text (without `@ai`) is the question. */
  messageId: string;
  /** Answer inside the question's thread even when it is a top-level message (a topic of a `threads` channel). */
  thread?: boolean;
  today?: string;
}

export interface PostedAnswer extends Answer {
  posted: { messageId: string; questionId: string; parentId: string | null };
  /** The question had been answered already: this is that answer, nothing was posted now. */
  replayed: boolean;
}

/** What the relation from an answer to its question carries (`core.related {kind: 'ai_answer'}`). */
export interface AiAnswerMeta {
  kind: 'ai_answer';
  source: string;
  model: string;
  found: boolean;
  shared: boolean;
  viewers: number;
  citations: Citation[];
}

export const AI_ANSWER_KIND = 'ai_answer';
const HINT = 'Ask me something after @ai — for example “@ai what did we decide about the rollout?”';

/** A uuid (v5-shaped) that only these parts produce — the answer's message and transaction follow from its question. */
function stableId(...parts: string[]): string {
  const h = createHash('sha1').update(parts.join(':')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** The question of an `@ai` message: `@ai` taken out, quoted lines (`> …`) dropped. */
export function aiQuestionOf(body: string): string {
  return body
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n')
    .replace(AI_CALL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface QuestionRow {
  id: string;
  discussion_id: string;
  parent_id: string | null;
  author_id: string;
  body: string;
  source: string;
  read_only: boolean;
  archived_at: Date | string | null;
}

/** The answer already posted for this question (by its transaction), as the caller reads it now. */
async function storedAnswer(k: Kernel, req: PostAnswerRequest, txId: string, answerId: string): Promise<PostedAnswer | null> {
  return k.db.tx(req.tenantId, req.actorId, async (tx) => {
    await as(tx, CORE_ROLE);
    const done = (await tx.query(`select actor_id from core.command_tx where id = $1`, [txId])).rows[0] as { actor_id: string } | undefined;
    if (!done) return null;
    const m = (await tx.query(`select m.body, m.parent_id from core.message m where m.id = $1`, [answerId])).rows[0] as { body: string; parent_id: string | null } | undefined;
    const r = (await tx.query(`select meta from core.relation where type = 'core.related' and from_id = $1 and to_id = $2 and deleted_at is null`, [answerId, req.messageId])).rows[0] as
      | { meta: AiAnswerMeta | null }
      | undefined;
    const meta = r?.meta;
    return {
      answer: m?.body ?? '',
      citations: meta?.citations ?? [],
      found: meta?.found ?? false,
      source: meta?.source ?? 'fake',
      model: meta?.model ?? 'fake-1',
      shared: true,
      viewers: meta?.viewers ?? 0,
      usage: { inputTokens: 0, outputTokens: 0 },
      context: { focus: 0, candidates: 0, tokens: 0, truncated: false },
      posted: { messageId: answerId, questionId: req.messageId, parentId: m?.parent_id ?? null },
      replayed: true,
    };
  });
}

/**
 * `@ai` in a discussion (D52): answer the caller's `@ai` message for everyone who reads the discussion — in the
 * intersection of their rights (ADR 0011 §2) — and post the answer as the caller's message with `source: 'ai'` and the
 * `ai_answer` relation to the question. Once per question: the answer's ids follow from the question, and a second call
 * returns what was posted the first time. The question must be the caller's own live message there, not an AI answer, and
 * say `@ai`; a read-only discussion takes no answer (`conflict`), one the caller does not read is `not_found`.
 */
export async function postAnswer(k: Kernel, ai: AiProvider, req: PostAnswerRequest, limits: AiLimits = AI_LIMITS): Promise<PostedAnswer> {
  const q = await k.db.tx(req.tenantId, req.actorId, async (tx) => {
    if (!(await k.roleOf(tx, req.actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    return (
      await tx.query(
        `select m.id, m.discussion_id, m.parent_id, m.author_id, m.body, m.source, d.read_only, d.archived_at
         from core.message m join core.discussion d on d.id = m.discussion_id join core.entity e on e.id = m.id
         where m.id = $1 and m.deleted_at is null and e.deleted_at is null and ${modulesSql('$2', 'e.')} and ${visibleSql('$3', 'e.audience', 'e.acl_ref')}`,
        [req.messageId, enabled, req.actorId],
      )
    ).rows[0] as QuestionRow | undefined;
  });
  if (!q || q.discussion_id !== req.discussionId || q.archived_at) throw new KolesError('not_found', 'message not found');
  if (q.author_id !== req.actorId) throw new KolesError('forbidden', 'only the author of an @ai message has it answered');
  if (q.source === 'ai' || !AI_QUESTION.test(q.body)) throw new KolesError('bad_input', 'the message does not ask @ai');
  const txId = stableId('koles', 'ai-answer', 'tx', req.tenantId, q.id);
  const answerId = stableId('koles', 'ai-answer', 'message', req.tenantId, q.id);
  const before = await storedAnswer(k, req, txId, answerId);
  if (before) return before;
  if (q.read_only) throw new KolesError('conflict', 'this conversation is read-only');

  const question = clip(aiQuestionOf(q.body), QUESTION_MAX);
  const viewers = await viewersOf(k, req.tenantId, req.actorId, q.discussion_id);
  const a: Answer = question
    ? await askFor(k, ai, { tenantId: req.tenantId, actorId: req.actorId, question, scope: q.discussion_id, shared: true, today: req.today }, limits)
    : {
        answer: HINT,
        citations: [],
        found: false,
        source: ai.ask ? ai.name : 'fake',
        model: ai.ask ? ai.model : 'fake-1',
        shared: viewers.length > 1,
        viewers: viewers.length,
        usage: { inputTokens: 0, outputTokens: 0 },
        context: { focus: 0, candidates: 0, tokens: 0, truncated: false },
      };
  const parentId = q.parent_id ?? (req.thread ? q.id : null);
  const meta: AiAnswerMeta = { kind: AI_ANSWER_KIND, source: a.source, model: a.model, found: a.found, shared: true, viewers: a.viewers, citations: a.citations };
  const r = await k.executeBatch({
    tenantId: req.tenantId,
    actorId: req.actorId,
    source: 'ai',
    txId,
    replay: true,
    meta: { ask: q.id, provider: a.source, model: a.model },
    steps: [
      { command: 'core.message.post', input: { id: answerId, discussionId: q.discussion_id, body: clip(a.answer, 9000), ...(parentId ? { parentId } : {}) } },
      { command: 'core.relation.link', input: { type: 'core.related', fromId: answerId, toId: q.id, meta } },
    ],
  });
  if (r.replayed) return (await storedAnswer(k, req, txId, answerId)) ?? { ...a, posted: { messageId: answerId, questionId: q.id, parentId }, replayed: true };
  return { ...a, shared: true, posted: { messageId: answerId, questionId: q.id, parentId }, replayed: false };
}
