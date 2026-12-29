/**
 * Extraction (ADR 0018 §4, “извлечение”): `POST /v1/ai/plan { intent: 'extract', sources: messageId[], text? }` — the
 * action items of messages (or of a selection inside one) become an ordinary plan of ADR 0016 §4: ≤ 20 steps, a draft the
 * person confirms, applied as one transaction, undone as one. Nothing here writes.
 *
 *   sources  read whole, in the caller's rights (a message the caller cannot read is `not_found`, never a hint); a `text`
 *            that is a part of the single source is the selection and is read instead of the whole body.
 *   fake     port of the prototype's `extract` (`ai/local.ts`): a sentence with a request/volunteer trigger (“can you…”,
 *            “we need to…”, “I'll take…”, «нужно…») or an imperative → a task: title cut at the first clause, the
 *            assignee — who volunteers, who is mentioned or addressed by name, the deadline — date words. A message with
 *            no such sentence still gives one task from its first sentence (the person asked for it explicitly).
 *            A sentence that says something was decided (“Decided: …”, “let's go with …”, «договорились …») is a
 *            decision, not a task: `messenger.decision.record` (ADR 0010, lane M2) with its source message, when the
 *            caller may record one; the same rules put the messenger's quiet chip under such a message.
 *            A decision step names its source message (`sourceMessageId`): the decision links to the message it came from.
 */
import { SYSTEM_ACTOR_ID } from '../system.ts';
import { KolesError, modulesSql, visibleSql, type Kernel } from '../kernel.ts';
import { as, CORE_ROLE } from '../db.ts';
import { messageText, transcriptsSql } from '../files.ts';
import { clip, escapeRe, extractDate, firstName, plain, sentences } from './parse.ts';
import type { AiPlanRequest, AiPlanResult, AiProposedStep, AiSource } from './providers.ts';

/** Messages one extraction reads at most. */
export const MAX_SOURCES = 20;

/** The messages, whole (with their recordings' transcripts, M4) and in the given order, if the caller reads every one of them. */
export async function loadSources(k: Kernel, tenantId: string, actorId: string, ids: readonly string[]): Promise<AiSource[]> {
  const want = [...new Set(ids)];
  if (!want.length) return [];
  if (want.length > MAX_SOURCES) throw new KolesError('bad_input', `at most ${MAX_SOURCES} messages at once`);
  const rows = await k.db.tx(tenantId, actorId, async (tx) => {
    if (!(await k.roleOf(tx, actorId))) throw new KolesError('forbidden', 'not a member of this space');
    const enabled = [...(await k.enabledModules(tx))];
    await as(tx, CORE_ROLE);
    return (
      await tx.query(
        `select m.id, m.body, m.author_id, m.author_name, m.discussion_id, d.subject_id, m.mentions, m.created_at, ${transcriptsSql('m')} as transcripts
         from core.message m join core.discussion d on d.id = m.discussion_id join core.entity e on e.id = m.id
         where m.id = any($1::uuid[]) and m.deleted_at is null and e.deleted_at is null and ${modulesSql('$2', 'e.')} and ${visibleSql('$3', 'e.audience')}`,
        [want, enabled, actorId],
      )
    ).rows as Array<{ id: string; body: string; author_id: string; author_name: string | null; discussion_id: string; subject_id: string | null; mentions: string[]; created_at: Date; transcripts: string | null }>;
  });
  if (rows.length !== want.length) throw new KolesError('not_found', 'message not found');
  return want.map((id) => {
    const r = rows.find((x) => x.id === id)!;
    // M4: a voice message's words are its transcript (read with the message's rights)
    return { id: r.id, body: messageText(r.body, r.transcripts), authorId: r.author_id, ...(r.author_name && { authorName: r.author_name }), discussionId: r.discussion_id, subjectId: r.subject_id, mentions: r.mentions ?? [], createdAt: new Date(r.created_at).toISOString() };
  });
}

const TASK_TRIGGER =
  /(?:^|[^\p{L}])(?:we (?:still )?need (?:someone )?to|someone (?:should|needs to|has to)|we should|you should|(?:can|could|would) (?:you|someone)|please|todo:?|action item:?|i can take|i'?ll take|i'?ll (?:write|do|fix|add|handle)|remind me to|need to|has to be done|нужно|надо|необходимо|можешь|можете|сможешь|пожалуйста|я возьму|возьму на себя|давай(?:те)?)\s+/iu;
const IMPERATIVE =
  /^(?:add|fix|write|update|review|send|create|check|move|remove|ship|test|draft|prepare|schedule|set up|setup|rename|document|investigate|clean up|migrate|design|mock|approve|run|book|call|ask|follow up|finish|merge|deploy|сделай|напиши|проверь|отправь|подготовь|исправь|добавь|позвони|согласуй|обнови)(?=$|[^\p{L}])/iu;
const DECISION =
  /(?:^|[^\p{L}])(decided|decision|let'?s go with|let'?s do|agreed|we'?ll go with|going with|we keep|final call|no .{3,40} until|решили|решено|договорились|окончательно|решение)(?=$|[^\p{L}])/iu;
const VOLUNTEER = /(?:^|[^\p{L}])(i can take|i'?ll take|i'?ll (?:write|do|fix|add|handle)|i can do|я возьму|возьму на себя|беру)(?=$|[^\p{L}])/iu;

/** A task title from a sentence: no leading address, no trailing reason or deadline, ≤ 11 words, capitalised. */
export function cutTitle(s: string, names: readonly string[]): string {
  let t = s;
  for (const n of names) t = t.replace(new RegExp(`^@?${escapeRe(n)}\\s*[,:—–-]\\s*`, 'iu'), '');
  t = t
    .replace(/\s+(before|so that|so|because|if|when|once|since|чтобы|потому что|если|когда)(?=$|[^\p{L}]).*$/iu, '')
    .replace(/\s+(by|on|until|due|до|к)\s+(today|tomorrow|mon|tue|wed|thu|fri|sat|sun|next|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d|сегодня|завтра|понедельник|вторник|сред|четверг|пятниц|суббот|воскресень).*$/iu, '')
    .replace(/\s+(today|tomorrow|сегодня|завтра|послезавтра)(?=$|[^\p{L}]).*$/iu, '')
    .replace(/[.?!…]+$/, '')
    .replace(/[`*]/g, '')
    .trim();
  const w = t.split(/\s+/);
  if (w.length > 11) t = w.slice(0, 11).join(' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/**
 * What was decided in a sentence that says so (“Decided: we ship on Oct 14.” → “We ship on Oct 14”; “Agreed.” → the next
 * sentence), and that sentence; null — no decision (a question is not one). Port of the prototype's `extract`.
 */
export function decisionOf(text: string): { text: string; quote: string } | null {
  const ss = sentences(plain(text));
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i]!;
    if (!DECISION.test(s) || s.endsWith('?')) continue;
    let body = s.split(/\s+/).length <= 3 && ss[i + 1] ? ss[i + 1]! : s;
    body = body
      .replace(/^(ok(ay)?|so|agreed|decided|decision|final call|решили|решено|договорились|решение)(?=$|[^\p{L}])[\s,.:—–-]*/iu, '')
      .replace(/^(we (have )?decided (to|that)|let'?s go with|let'?s|we'?ll go with|going with|мы решили|решили)\s+/iu, '')
      .replace(/@\S+\s+owns.*$/i, '')
      .replace(/[.!]+$/, '')
      .trim();
    if (body.split(/\s+/).length < 3) continue;
    return { text: body.charAt(0).toUpperCase() + body.slice(1), quote: clip(s, 200) };
  }
  return null;
}

interface Item {
  title: string;
  assigneeId?: string;
  dueOn?: string;
  quote: string;
  source?: AiSource;
}

/** The action items of one text (a message, or a selection). */
function itemsOf(text: string, src: AiSource | undefined, req: AiPlanRequest): Item[] {
  const members = req.context.members;
  const names = members.map((m) => firstName(m.name));
  const author = src?.authorId ?? req.context.user.id;
  const body = plain(text);
  const out: Item[] = [];
  for (const s of sentences(body)) {
    if (DECISION.test(s) && !s.endsWith('?')) continue; // a decision, not an action item
    const trig = TASK_TRIGGER.exec(s);
    let title = '';
    if (trig) {
      const after = s.slice(trig.index + trig[0].length);
      const taking = /take|возьму|беру/i.test(trig[0]);
      if (taking && /^(it|this|that|это)(?=$|[^\p{L}])/iu.test(after)) continue;
      title = cutTitle(`${taking && !/возьму|беру/i.test(trig[0]) ? 'take ' : ''}${after.replace(/^(to|please)\s+/i, '').split(/,\s*/)[0]}`, names);
    } else {
      const bare = s.replace(/^@\S+\s+/, '');
      const addressed = names.reduce((x, n) => x.replace(new RegExp(`^${escapeRe(n)}\\s*[,:—–-]\\s*`, 'iu'), ''), bare);
      if (IMPERATIVE.test(addressed)) title = cutTitle(addressed, names);
    }
    if (!title || title.split(/\s+/).length < 2 || out.some((o) => o.title.toLowerCase() === title.toLowerCase())) continue;
    out.push({ title, ...assignee(s, body, author, src, members), ...due(s, req.context.today), quote: clip(s, 200), source: src });
  }
  return out;
}

function assignee(sentence: string, body: string, author: string, src: AiSource | undefined, members: ReadonlyArray<{ id: string; name: string }>): { assigneeId?: string } {
  if (VOLUNTEER.test(sentence)) return { assigneeId: author };
  const known = (id: string | undefined) => (id && members.some((m) => m.id === id) ? id : undefined);
  const mentioned = known(src?.mentions.find((id) => id !== author));
  if (mentioned) return { assigneeId: mentioned };
  const named = members.find((m) => m.id !== author && new RegExp(`(^|[.!?]\\s+)${escapeRe(firstName(m.name))}\\s*[,—–:-]`, 'iu').test(body));
  return named ? { assigneeId: named.id } : {};
}

function due(sentence: string, today: string): { dueOn?: string } {
  const d = extractDate(sentence, today).date;
  return d ? { dueOn: d } : {};
}

/** The messenger's decision command (ADR 0010) — proposed only when it is among the caller's tools. */
const DECISION_COMMAND = 'messenger.decision.record';

/**
 * FakeProvider.plan for `intent: 'extract'`: one `messenger.decision.record` per message that states a decision (when the
 * caller may record decisions) and one `tasks.task.create` per action item.
 */
export function extractPlan(req: AiPlanRequest): AiPlanResult {
  const tool = req.tools.find((t) => t.command === 'tasks.task.create');
  const decide = req.tools.find((t) => t.command === DECISION_COMMAND);
  const props = Object.keys((tool?.input_schema.properties as Record<string, unknown> | undefined) ?? {});
  const decideProps = Object.keys((decide?.input_schema.properties as Record<string, unknown> | undefined) ?? {});
  const usage = { inputTokens: Math.ceil(req.text.length / 4) + req.context.tokens, outputTokens: 0 };
  if (!tool && !decide) return { steps: [], message: 'Nothing to create here: tasks are not available to you in this space.', usage };
  const sources = req.sources?.length ? req.sources : undefined;
  const texts: Array<{ text: string; src?: AiSource }> = sources ? sources.map((s) => ({ text: s.body, src: s })) : [{ text: req.text }];
  const items: Item[] = [];
  const decisions: Array<{ text: string; src?: AiSource }> = [];
  for (const t of texts) {
    const d = decide ? decisionOf(t.text) : null;
    if (d) decisions.push({ text: d.text, src: t.src });
    if (!tool) continue;
    const found = itemsOf(t.text, t.src, req);
    if (!found.length && !d) {
      // Asked for explicitly: the message still becomes one task, from its first sentence.
      const first = sentences(plain(t.text)).find((s) => s.split(/\s+/).length >= 2);
      const title = first ? cutTitle(first, req.context.members.map((m) => firstName(m.name))) : '';
      if (title) found.push({ title, ...due(first!, req.context.today), quote: clip(first!, 200), source: t.src });
    }
    for (const f of found) if (!items.some((i) => i.title.toLowerCase() === f.title.toLowerCase())) items.push(f);
  }
  // Into the project of what is in focus: the project itself, or the task the discussion is about.
  const project = req.context.focus.find((e) => e.type === 'tasks.project')?.id ?? (req.context.focus.find((e) => e.type === 'tasks.task')?.data?.projectId as string | undefined);
  const nameOf = (id: string) => req.context.members.find((m) => m.id === id)?.name;
  const steps: AiProposedStep[] = decisions.map((d) => {
    const input: Record<string, unknown> = { text: d.text };
    if (d.src && decideProps.includes('sourceMessageId')) input.sourceMessageId = d.src.id;
    if (d.src && d.src.authorId !== SYSTEM_ACTOR_ID && decideProps.includes('decidedBy')) input.decidedBy = [d.src.authorId];
    return { command: DECISION_COMMAND, input, summary: `Record decision “${d.text}”` };
  });
  for (const i of items) {
    const input: Record<string, unknown> = { title: i.title };
    if (i.dueOn && props.includes('dueOn')) input.dueOn = i.dueOn;
    if (i.assigneeId && props.includes('assigneeId')) input.assigneeId = i.assigneeId;
    if (typeof project === 'string' && props.includes('projectId')) input.projectId = project;
    if (props.includes('description')) input.description = `From ${i.source ? (i.source.authorName ?? nameOf(i.source.authorId) ?? 'a message') : 'a message'}: “${i.quote}”`;
    steps.push({ command: 'tasks.task.create', input });
  }
  const tasks = items.length;
  const from = sources ? `${sources.length} ${sources.length === 1 ? 'message' : 'messages'}` : 'the text';
  const what = [decisions.length ? `${decisions.length} ${decisions.length === 1 ? 'decision' : 'decisions'}` : '', tasks ? `${tasks} ${tasks === 1 ? 'task' : 'tasks'}` : ''].filter(Boolean).join(' and ');
  return {
    steps,
    message: steps.length ? `${what} from ${from}` : `No action items in ${from}.`,
    usage: { ...usage, outputTokens: Math.ceil(JSON.stringify(steps).length / 4) },
  };
}
