/**
 * Catch-up (ADR 0018 §4, “catch-up”): `POST /v1/ai/catchup { discussionId?, since?, limit? }` — what happened in a
 * discussion (or in every discussion the caller reads) since a moment, as 3–6 points, each citing its message.
 *
 *   read     the messages after `since` (or the last `limit`, default 50, at most 200), newest first, not the caller's own,
 *            in the rights of the viewers (personal: the caller; a catch-up shown in a shared place: all its readers).
 *   score    port of the prototype's scoring (`ai/local.ts` catchup): addressed to me (mention +4, by name +3), a question
 *            +1.5, a request +1, a decision +2.5, reactions ×0.7, length (log), numbers/bold +0.4, a file +0.5, top level
 *            +0.3, system −2, AI output −1. Keep max(min(3, n), min(6, ⌈n / 2.5⌉)), then in time order.
 *   lines    the provider writes one line per point (FakeProvider: `localLine`, deterministic); citations are the server's:
 *            each point cites exactly its message.
 */
import { KolesError, modulesSql, type Kernel } from '../kernel.ts';
import { as, CORE_ROLE } from '../db.ts';
import { viewersSql } from './context.ts';
import { messageText, transcriptsSql } from '../files.ts';
import { clip, DECISION_RE, escapeRe, firstName, plain, REQUEST_RE, sentences } from './parse.ts';
import type { Citation } from './ask.ts';
import type { AiCatchupPoint, AiContext, AiProvider, AiUsage } from './providers.ts';

export const CATCHUP_LIMIT = { default: 50, max: 200 } as const;
const TEXT_MAX = 2000;

export interface CatchupRequest {
  tenantId: string;
  actorId: string;
  /** One discussion; absent — every discussion the viewers read. */
  discussionId?: string;
  /** ISO instant: only messages after it (the caller's “last read”). Absent — the last `limit` messages. */
  since?: string;
  limit?: number;
  /** Who will see the catch-up; default the caller (personal context). */
  viewers?: string[];
  /** Keep the caller's own messages (a summary asked for in a shared place is about everyone's messages). */
  includeMine?: boolean;
}

export interface CatchupPointOut {
  /** One line, no marker. */
  text: string;
  citations: Citation[];
}

export interface Catchup {
  /** The whole catch-up: a heading line and one `- line [n]` per point; “nothing new” when there is none. */
  summary: string;
  points: CatchupPointOut[];
  /** Every point's citation, in order — `[n]` in the summary is `citations[n-1]`. */
  citations: Citation[];
  /** How many messages it looked at. */
  count: number;
  since: string | null;
  discussionId: string | null;
  source: string;
  model: string;
  usage: AiUsage;
}

interface Row {
  id: string;
  discussion_id: string;
  parent_id: string | null;
  author_id: string;
  /** Who wrote it, when they have no account here: an import, an incoming webhook (ADR 0027). */
  author_name: string | null;
  body: string;
  mentions: string[];
  source: string;
  created_at: Date | string;
  subject_id: string | null;
  d_title: string;
  reactions: number;
  files: number;
  file_name: string | null;
  /** The text includes a recording's transcript (M4): the point is the message's words, not “shared <file>”. */
  voice?: boolean;
}

const iso = (v: Date | string) => new Date(v).toISOString();

/** Scoring of the prototype (see the file's head). */
function score(m: Row, me: { id: string; first: string }) {
  const text = plain(m.body);
  const mention = m.mentions.includes(me.id);
  const byName = me.first.length > 1 && new RegExp(`(^|[.!?]\\s+)${escapeRe(me.first)}(?=$|[^\\p{L}])|(^|[^\\p{L}])${escapeRe(me.first)}\\s*[,—–-]|(^|[^\\p{L}])${escapeRe(me.first)}\\?`, 'iu').test(text);
  let s = 1;
  if (mention) s += 4;
  if (byName) s += 3;
  if (/\?/.test(text)) s += 1.5;
  if (REQUEST_RE.test(text)) s += 1;
  if (DECISION_RE.test(text)) s += 2.5;
  s += m.reactions * 0.7;
  s += Math.min(2, Math.log10(1 + text.length) * 0.8);
  if (/\*\*|\d/.test(m.body)) s += 0.4;
  if (m.files) s += 0.5;
  if (!m.parent_id) s += 0.3;
  if (m.source === 'system') s -= 2;
  if (m.source === 'ai') s -= 1;
  return { s, toMe: mention || byName };
}

/** How many points: at least 3 (or all, when fewer), up to 6 for a long backlog. */
export const pointsFor = (n: number) => Math.max(Math.min(3, n), Math.min(6, Math.ceil(n / 2.5)));

/** How much a sentence says: words (≤ 22), minus a greeting, plus numbers/quotes and decisions. */
const infoOf = (x: string) =>
  Math.min(22, x.split(/\s+/).length) - (/^(hey|hi|hello|quick|so|ok|okay|morning|thanks|привет|ок|спасибо)(?=$|[^\p{L}])/iu.test(x) ? 12 : 0) + (/\d|`|“/.test(x) ? 3 : 0) + (DECISION_RE.test(x) ? 4 : 0);

/** The informative sentence of a message: the question put to me, else the densest one (port of `describe`). */
export function pickSentence(p: Pick<AiCatchupPoint, 'text' | 'toMe' | 'question' | 'myName'>): string {
  const all = sentences(p.text);
  const ss = all.filter((x) => x.split(/\s+/).length > 2 || all.length === 1);
  let s = (p.toMe && p.question ? ss.find((x) => x.includes('?')) : undefined) ?? ss.toSorted((x, y) => infoOf(y) - infoOf(x))[0] ?? '';
  s = s.replace(new RegExp(`^@?${escapeRe(p.myName)}(?=$|[^\\p{L}])\\s*[,—–:-]*\\s*`, 'iu'), '');
  return clip(s.charAt(0).toUpperCase() + s.slice(1), 140);
}

/** The deterministic line of a point (FakeProvider.catchup). */
export function localLine(p: AiCatchupPoint): string {
  const s = pickSentence(p);
  const who = firstName(p.authorName);
  const where = p.where ? ` in “${p.where}”` : '';
  if (p.toMe && p.question) return `${who} asks you${where}: ${s}`;
  if (p.toMe) return `${who} → you${where}: ${s}`;
  if (p.decision) return `${who} proposes${where}: ${s}`;
  if (p.fileName) return `${who} shared ${p.fileName}${where}${s ? ` — ${s}` : ''}`;
  if (p.question) return `${who} asks${where}: ${s}`;
  return `${who}${where}: ${s}`;
}

export async function catchupOf(k: Kernel, ai: AiProvider, req: CatchupRequest): Promise<Catchup> {
  const limit = Math.min(Math.max(1, Math.trunc(req.limit ?? CATCHUP_LIMIT.default) || CATCHUP_LIMIT.default), CATCHUP_LIMIT.max);
  const since = req.since ? new Date(req.since) : null;
  if (since && Number.isNaN(since.getTime())) throw new KolesError('bad_input', 'since must be an ISO date-time');
  const viewers = [...new Set([req.actorId, ...(req.viewers ?? [])])];

  const read = await k.db.tx(req.tenantId, req.actorId, async (tx) => {
    if (!(await k.roleOf(tx, req.actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    let heading: string | null = null;
    if (req.discussionId) {
      // A discussion the caller cannot read is not found — the same answer as one that does not exist.
      const d = (await tx.query(`select title from core.entity e where id = $1 and type = 'core.discussion' and deleted_at is null and ${modulesSql('$2')} and ${viewersSql('$3')}`, [req.discussionId, enabled, viewers]))
        .rows[0] as { title: string } | undefined;
      if (!d) throw new KolesError('not_found', 'discussion not found');
      heading = d.title;
    }
    const found = (
      await tx.query(
        `select m.id, m.discussion_id, m.parent_id, m.author_id, m.author_name, left(m.body, ${TEXT_MAX}) as body, m.mentions, m.source, m.created_at, d.subject_id, de.title as d_title,
           (select count(*) from core.message_reaction r where r.message_id = m.id)::int as reactions,
           (select count(*) from core.file f where f.parent_id = m.id and f.deleted_at is null)::int as files,
           (select f.name from core.file f where f.parent_id = m.id and f.deleted_at is null order by f.created_at, f.id limit 1) as file_name,
           ${transcriptsSql('m')} as transcripts
         from core.message m
         join core.discussion d on d.id = m.discussion_id
         join core.entity de on de.id = d.id
         join core.entity e on e.id = m.id
         where m.deleted_at is null and e.deleted_at is null
           and ($1::uuid is null or m.discussion_id = $1)
           and ($2::timestamptz is null or m.created_at > $2)
           and ($3::boolean or m.author_id <> $4)
           and ${modulesSql('$5', 'e.')} and ${viewersSql('$6')}
         order by m.created_at desc, m.id desc
         limit $7`,
        [req.discussionId ?? null, since?.toISOString() ?? null, !!req.includeMine, req.actorId, enabled, viewers, limit],
      )
    ).rows as Array<Row & { transcripts: string | null }>;
    // M4: a voice message says what its transcript says — counted, quoted and cited like its text
    const worded = found.map(({ transcripts, ...r }) => (transcripts ? { ...r, body: messageText(r.body, transcripts).slice(0, TEXT_MAX), voice: true } : r));
    const people = (await tx.query(`select a.id, a.name from core.membership m join core.account a on a.id = m.account_id`)).rows as Array<{ id: string; name: string }>;
    return { rows: worded.toReversed(), members: people, title: heading };
  });
  const { rows, members, title } = read;

  const nameOf = (id: string) => members.find((m) => m.id === id)?.name ?? 'Someone';
  const me = { id: req.actorId, first: firstName(nameOf(req.actorId)) };
  const scored = rows.map((m, i) => ({ m, i, ...score(m, me) }));
  const top = scored
    .toSorted((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, pointsFor(rows.length))
    .toSorted((a, b) => a.i - b.i);
  const many = !req.discussionId;
  const points: AiCatchupPoint[] = top.map((t, n) => {
    const text = plain(t.m.body);
    return {
      n: n + 1,
      authorName: t.m.author_name ?? nameOf(t.m.author_id),
      text,
      toMe: t.toMe,
      question: /\?/.test(text),
      decision: DECISION_RE.test(text),
      ...(t.m.file_name && !t.m.voice && { fileName: t.m.file_name }),
      ...(many && { where: t.m.d_title }),
      myName: me.first,
    };
  });

  const context: AiContext = {
    today: new Date().toISOString().slice(0, 10),
    space: { name: '', kind: '' },
    user: { id: req.actorId, name: nameOf(req.actorId), role: '' },
    members: [],
    focus: [],
    candidates: [],
    tokens: 0,
    truncated: false,
    ...(viewers.length > 1 && { viewers }),
  };
  const out = points.length && ai.catchup ? await ai.catchup({ context, points }) : { lines: points.map(localLine), usage: { inputTokens: 0, outputTokens: 0 } };
  const lines = points.map((p, i) => out.lines[i]?.trim() || localLine(p));
  const citations: Citation[] = top.map((t, i) => ({
    entityId: t.m.subject_id ?? t.m.discussion_id,
    messageId: t.m.id,
    type: 'core.message',
    title: t.m.d_title,
    quote: pickSentence(points[i]!),
  }));
  const from = since ? `Since ${since.toISOString().slice(0, 16).replace('T', ' ')} UTC` : `The last ${rows.length} ${rows.length === 1 ? 'message' : 'messages'}`;
  const place = title ? ` in “${title}”` : '';
  const summary = points.length ? `${from}${place}:\n${lines.map((l, i) => `- ${l} [${i + 1}]`).join('\n')}` : `Nothing new${place}${since ? ` since ${since.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}.`;
  return {
    summary,
    points: lines.map((text, i) => ({ text, citations: [citations[i]!] })),
    citations,
    count: rows.length,
    since: since ? iso(since) : null,
    discussionId: req.discussionId ?? null,
    source: points.length && ai.catchup ? ai.name : 'fake',
    model: points.length && ai.catchup ? ai.model : 'fake-1',
    usage: out.usage,
  };
}
