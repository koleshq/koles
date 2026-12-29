/**
 * AI providers (ADR 0016 §4, [[ai-layer]] component 5). A provider turns a request + permission-filtered context +
 * the caller's tools into a PLAN — proposed command calls — or rewrites a field's text. It never executes anything:
 * the plan goes back to the person, and only an explicit apply runs it through the command bus.
 *
 *   none               the default: without a key AI is off — its endpoints answer `ai_disabled`, the app hides its AI parts
 *   AnthropicProvider  only with KOLES_ANTHROPIC_API_KEY (model: KOLES_ANTHROPIC_MODEL, default claude-sonnet-5)
 *   FakeProvider       deterministic, no network: tests and e2e only (KOLES_AI_FAKE=1 with KOLES_DEV=1)
 *
 * There is no other backend: a local model CLI as a backend is not allowed (owner, D10) and nothing is auto-detected.
 */
import Anthropic from '@anthropic-ai/sdk';
import { breakdownParts, parseLine, rephrase, splitLines } from './parse.ts';
import { localAnswer } from './ask.ts';
import { localLine } from './catchup.ts';
import { extractPlan } from './extract.ts';

/** A module command offered to the model as a tool (tool-name alphabet: `.` → `__`). */
export interface AiTool {
  name: string;
  command: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface AiContextItem {
  id: string;
  type: string;
  title: string;
  state: string;
  /** Short primitive fields of the snapshot (status, dates, ids) — long texts are cut. */
  data?: Record<string, unknown>;
  snippet?: string | null;
}

/** What the model may know for one request (ai/context.ts): the caller's view only. */
export interface AiContext {
  /** The caller's calendar day, `YYYY-MM-DD` — date words resolve against it. */
  today: string;
  space: { name: string; kind: string };
  user: { id: string; name: string; role: string };
  /** People of the space: ids, names and roles only — no addresses. */
  members: Array<{ id: string; name: string; role: string }>;
  /** Entities the person has open or selected (passed explicitly), read with their rights. */
  focus: AiContextItem[];
  /** Entities found by search for the request text, with their rights. */
  candidates: AiContextItem[];
  /** Estimated tokens of this context (~4 characters per token). */
  tokens: number;
  /** True when the budget cut items off. */
  truncated: boolean;
  /** Shared context (ADR 0018 §4): everyone who will see the result — the context is what ALL of them may read. Absent = the caller alone. */
  viewers?: string[];
}

/**
 * `items` — the text is a list of things to create (paste, quick entry); `breakdown` — split the text into steps;
 * `extract` — the action items of messages (or a selection of them) become commands (ADR 0018 §4, извлечение).
 */
export type AiIntent = 'auto' | 'items' | 'breakdown' | 'extract';

/** A message an extraction reads (ai/extract.ts), in the caller's rights, whole. */
export interface AiSource {
  id: string;
  body: string;
  authorId: string;
  /** Set for an author without an account here (ADR 0027). */
  authorName?: string;
  discussionId: string;
  subjectId: string | null;
  mentions: string[];
  createdAt: string;
}

export interface AiPlanRequest {
  text: string;
  intent: AiIntent;
  tools: AiTool[];
  context: AiContext;
  /** `extract`: the messages the text comes from (the text is their bodies, or a selection of one). */
  sources?: AiSource[];
}

/** One numbered piece of the context an answer may cite (ai/ask.ts builds them from the context, in order). */
export interface AiEvidence {
  /** 1-based; the answer cites it as `[n]`. */
  n: number;
  /** The context item: an entity, or a message. */
  id: string;
  type: string;
  title: string;
  /** What the quote is taken from: a message's text, an object's title and matched fragment. */
  text: string;
  /** A message: who wrote it, when, where. */
  authorName?: string;
  createdAt?: string;
  where?: string;
  /** An object: short fields (status, dates, people ids). */
  data?: Record<string, unknown>;
  /** A message said where the question is asked (the scope's discussion). */
  inScope?: boolean;
}

export interface AiAskRequest {
  question: string;
  context: AiContext;
  evidence: AiEvidence[];
}

export interface AiAskResult {
  answer: string;
  /** `source` — an evidence number; the server drops any that is not one, and a quote that is not in its text. */
  citations: Array<{ source: number; quote: string }>;
  usage: AiUsage;
}

/** Catch-up: the messages the server picked (ai/catchup.ts), one line each is wanted. */
export interface AiCatchupRequest {
  context: AiContext;
  points: AiCatchupPoint[];
}

export interface AiCatchupPoint {
  n: number;
  authorName: string;
  /** The message's text (≤ 2 000 characters). */
  text: string;
  /** It mentions the person, or names them. */
  toMe: boolean;
  question: boolean;
  /** It reads like a decision (“let's go with”, «решили»). */
  decision: boolean;
  /** The name of a file it carries. */
  fileName?: string;
  /** “in “<discussion>”” when the catch-up spans several discussions. */
  where?: string;
  /** The person catching up, first name: a line does not start with their own name. */
  myName: string;
}

export interface AiCatchupResult {
  /** One line per point, in the order given; a missing or empty line falls back to the deterministic one. */
  lines: string[];
  usage: AiUsage;
}

export interface AiProposedStep {
  command: string;
  input: Record<string, unknown>;
  summary?: string;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AiPlanResult {
  steps: AiProposedStep[];
  message: string;
  usage: AiUsage;
}

export type AiSuggestAction = 'rephrase';

export interface AiSuggestRequest {
  text: string;
  action: AiSuggestAction;
  context: AiContext;
}

export interface AiSuggestResult {
  text: string;
  usage: AiUsage;
}

export interface AiProvider {
  /** `fake` | `anthropic` — goes into the audit of every applied step and the source badge of every answer (D32). */
  readonly name: string;
  readonly model: string;
  plan(req: AiPlanRequest): Promise<AiPlanResult>;
  suggest(req: AiSuggestRequest): Promise<AiSuggestResult>;
  /** Answer with citations (AI v1). Absent → the deterministic engine answers, and the answer says `fake`. */
  ask?(req: AiAskRequest): Promise<AiAskResult>;
  /** Catch-up lines (AI v1). Absent → the deterministic lines, `fake`. */
  catchup?(req: AiCatchupRequest): Promise<AiCatchupResult>;
}

const estimate = (s: string) => Math.ceil(s.length / 4);

/**
 * The deterministic stand-in of the tests (KOLES_AI_FAKE=1 on a development server). Understands: “create a task to … tomorrow” / «создай задачу …»,
 * “break down <task>” / «разбей …», “done <task>” / «закрой …»; several lines → one item per line (a bare line is a
 * task). Tasks go into the focused project when one is in focus. Date words: today/tomorrow/weekday/next week/in N days.
 */
export class FakeProvider implements AiProvider {
  readonly name = 'fake';
  readonly model = 'fake-1';

  async plan(req: AiPlanRequest): Promise<AiPlanResult> {
    const has = (c: string) => req.tools.find((t) => t.command === c);
    const props = (c: string) => Object.keys((has(c)?.input_schema.properties as Record<string, unknown> | undefined) ?? {});
    const known = [...req.context.focus, ...req.context.candidates];
    const project = req.context.focus.find((e) => e.type === 'tasks.project');
    const steps: AiProposedStep[] = [];
    const skipped: string[] = [];

    const newTask = (title: string, date: string | null, extra: Record<string, unknown> = {}) => {
      if (!has('tasks.task.create')) {
        skipped.push(title);
        return;
      }
      const input: Record<string, unknown> = { title, ...extra };
      if (date && props('tasks.task.create').includes('dueOn')) input.dueOn = date;
      if (project && props('tasks.task.create').includes('projectId')) input.projectId = project.id;
      steps.push({ command: 'tasks.task.create', input });
    };
    const findTask = (title: string) => {
      const t = title.toLowerCase();
      return known.find((e) => e.type === 'tasks.task' && e.title.toLowerCase() === t) ?? known.find((e) => e.type === 'tasks.task' && e.title.toLowerCase().includes(t));
    };
    const breakdown = (title: string) => {
      const parent = findTask(title);
      const withParent = parent && props('tasks.task.create').includes('parentId');
      for (const part of breakdownParts(title)) newTask(withParent ? part : `${parent?.title ?? title}: ${part}`, null, withParent ? { parentId: parent.id } : {});
    };

    if (req.intent === 'extract') return extractPlan(req);
    const lines = splitLines(req.text);
    if (req.intent === 'breakdown') breakdown(lines.join(' '));
    else {
      const many = lines.length > 1 || req.intent === 'items';
      for (const line of lines) {
        const p = parseLine(line, req.context.today, many);
        if (p.kind === 'task') newTask(p.title, p.date);
        else if (p.kind === 'breakdown') breakdown(p.title);
        else if (p.kind === 'complete') {
          const t = findTask(p.title);
          if (t && has('tasks.task.complete')) steps.push({ command: 'tasks.task.complete', input: { id: t.id, done: true } });
          else skipped.push(p.title);
        } else skipped.push(line);
      }
    }
    const message = steps.length
      ? `${steps.length} ${steps.length === 1 ? 'change' : 'changes'} to apply${skipped.length ? ` (${skipped.length} line${skipped.length === 1 ? '' : 's'} not understood)` : ''}`
      : 'Nothing to do. Try “create a task to call the bank tomorrow”, “break down <task>” or paste a few lines.';
    return { steps, message, usage: { inputTokens: estimate(req.text) + req.context.tokens, outputTokens: estimate(JSON.stringify(steps)) } };
  }

  async suggest(req: AiSuggestRequest): Promise<AiSuggestResult> {
    const text = rephrase(req.text);
    return { text, usage: { inputTokens: estimate(req.text), outputTokens: estimate(text) } };
  }

  async ask(req: AiAskRequest): Promise<AiAskResult> {
    return localAnswer(req);
  }

  async catchup(req: AiCatchupRequest): Promise<AiCatchupResult> {
    const lines = req.points.map((p) => localLine(p));
    return { lines, usage: { inputTokens: estimate(JSON.stringify(req.points)), outputTokens: estimate(lines.join('\n')) } };
  }
}

const PLAN_SYSTEM = `You are the assistant of Koles, a work platform. You act only by proposing calls of the tools given — each tool is a platform command.
Propose ALL the calls the request needs, in this single turn, in the order they should run. Nothing runs until the person confirms the whole list.
The context lists what the person can see (already filtered by their permissions). Use ids from it verbatim; never invent ids.
Dates are YYYY-MM-DD; "today" in the context is the person's calendar day. Omit optional fields you do not know.
Propose at most 20 calls. If no tool fits, propose none and answer in one short sentence.`;

const INTENT: Record<AiIntent, string> = {
  auto: '',
  items: '\nThe text is a list of things to create: one object per line, a bare line is a task.',
  breakdown: '\nBreak the text (a task) down into 3 to 7 concrete subtasks.',
  extract:
    '\nThe text is messages of a conversation (or a part of one). Propose one call per action item they contain — something someone has to do; ' +
    'take the assignee from who is asked or who volunteers (a member id from the context) and the deadline from the text. Ignore chatter.',
};

/** One attempt of a request. A person is waiting for it: the SDK's own ten minutes only hold a connection. */
const AI_TIMEOUT_MS = 60_000;

/** Anthropic Messages API with tool use. Picked only with KOLES_ANTHROPIC_API_KEY; `fetch` is injectable for tests. */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;

  constructor(opts: { apiKey: string; model?: string; baseURL?: string; fetch?: typeof fetch }) {
    this.model = opts.model ?? 'claude-sonnet-5';
    // baseURL is explicit: the SDK would otherwise take ANTHROPIC_BASE_URL from the environment of whoever runs the server.
    this.client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL ?? 'https://api.anthropic.com', fetch: opts.fetch, timeout: AI_TIMEOUT_MS, maxRetries: opts.fetch ? 0 : 1 });
  }

  async plan(req: AiPlanRequest): Promise<AiPlanResult> {
    const msg = await this.client.messages.create({
      model: this.model,
      max_tokens: 2048,
      system: PLAN_SYSTEM + INTENT[req.intent],
      tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as Anthropic.Tool.InputSchema })),
      tool_choice: { type: 'auto' },
      messages: [
        {
          role: 'user',
          content: `Context (JSON):\n${JSON.stringify(contextForModel(req.context))}${req.sources?.length ? `\n\nMessages (JSON):\n${JSON.stringify(req.sources.map((m) => ({ id: m.id, authorId: m.authorId, ...(m.authorName && { authorName: m.authorName }), createdAt: m.createdAt, mentions: m.mentions, text: m.body })))}` : ''}\n\nRequest:\n${req.text}`,
        },
      ],
    });
    const steps: AiProposedStep[] = [];
    for (const b of msg.content) {
      if (b.type !== 'tool_use') continue;
      const tool = req.tools.find((t) => t.name === b.name);
      if (tool) steps.push({ command: tool.command, input: (b.input ?? {}) as Record<string, unknown> });
    }
    const message = msg.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n')
      .trim();
    return { steps, message, usage: { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens } };
  }

  async suggest(req: AiSuggestRequest): Promise<AiSuggestResult> {
    const msg = await this.client.messages.create({
      model: this.model,
      max_tokens: 1024,
      system: 'Rewrite the text the person is typing into a field: clear, concise, same language, same meaning. Reply with the rewritten text only.',
      messages: [{ role: 'user', content: `Context (JSON):\n${JSON.stringify(contextForModel(req.context))}\n\nText:\n${req.text}` }],
    });
    const text = msg.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('')
      .trim();
    return { text, usage: { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens } };
  }

  async ask(req: AiAskRequest): Promise<AiAskResult> {
    const msg = await this.client.messages.create({
      model: this.model,
      max_tokens: 1024,
      system: ASK_SYSTEM,
      messages: [
        {
          role: 'user',
          content: `Context (JSON):\n${JSON.stringify(contextForModel({ ...req.context, focus: [], candidates: [] }))}\n\nSources (JSON):\n${JSON.stringify(req.evidence.map(evidenceForModel))}\n\nQuestion:\n${req.question}`,
        },
      ],
    });
    const text = textOf(msg);
    const parsed = jsonOf(text) as { answer?: unknown; citations?: unknown } | null;
    const citations = Array.isArray(parsed?.citations)
      ? parsed.citations.flatMap((c: unknown) => {
          const x = c as { source?: unknown; quote?: unknown };
          return typeof x.source === 'number' ? [{ source: x.source, quote: typeof x.quote === 'string' ? x.quote : '' }] : [];
        })
      : [];
    return { answer: typeof parsed?.answer === 'string' ? parsed.answer : text, citations, usage: { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens } };
  }

  async catchup(req: AiCatchupRequest): Promise<AiCatchupResult> {
    const msg = await this.client.messages.create({
      model: this.model,
      max_tokens: 1024,
      system: CATCHUP_SYSTEM,
      messages: [{ role: 'user', content: `Messages (JSON):\n${JSON.stringify(req.points)}` }],
    });
    const parsed = jsonOf(textOf(msg));
    const lines = Array.isArray(parsed) ? parsed.map((l: unknown) => (typeof l === 'string' ? l.trim() : '')) : [];
    return { lines, usage: { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens } };
  }
}

const ASK_SYSTEM = `You answer questions of a person in Koles, a work platform, ONLY from the numbered sources given (already filtered by the permissions of everyone who will read the answer).
Reply with JSON only: {"answer": "...", "citations": [{"source": <number>, "quote": "<exact words copied from that source's text>"}]}.
Mark every fact in the answer with its source as [n]. Quote at most 25 words per citation, copied verbatim. Never invent ids, names or facts.
If the sources do not answer the question, reply {"answer": "", "citations": []}. Answer in the language of the question, briefly.`;

const CATCHUP_SYSTEM = `Summarise each message for a person catching up on a conversation: one short line per message, in the order given, in the language of the message.
Start with the author's first name; say "asks you" when the message asks the person something (toMe and question), "→ you" when it is addressed to them.
Reply with a JSON array of strings only, one per message.`;

const textOf = (msg: Anthropic.Message) =>
  msg.content
    .flatMap((b) => (b.type === 'text' ? [b.text] : []))
    .join('')
    .trim();

/** The first JSON value in a model's reply (it may wrap it in a code fence); null when there is none. */
function jsonOf(text: string): unknown {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (m ? m[1]! : text).trim();
  const start = body.search(/[[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(body.slice(start));
  } catch {
    return null;
  }
}

const evidenceForModel = (e: AiEvidence) => ({ n: e.n, type: e.type, title: e.title, text: e.text, ...(e.authorName && { author: e.authorName }), ...(e.createdAt && { at: e.createdAt }), ...(e.where && { where: e.where }), ...(e.data && { data: e.data }) });

/** The context as the model reads it (the counters stay on the server). */
const contextForModel = (c: AiContext) => ({ today: c.today, space: c.space, user: c.user, members: c.members, focus: c.focus, objects: c.candidates });

/**
 * The provider of this installation: Anthropic when KOLES_ANTHROPIC_API_KEY is set (the operator's own key), otherwise
 * null — AI is off. Nothing else is ever picked implicitly; the fake one only when a development server asks for it.
 */
export function pickProvider(env: Record<string, string | undefined> = process.env): AiProvider | null {
  const key = env.KOLES_ANTHROPIC_API_KEY?.trim();
  if (key) return new AnthropicProvider({ apiKey: key, model: env.KOLES_ANTHROPIC_MODEL?.trim() || undefined, baseURL: env.KOLES_ANTHROPIC_BASE_URL?.trim() || undefined });
  return fakeAi(env) ? new FakeProvider() : null;
}

export const fakeAi = (env: Record<string, string | undefined>) => env.KOLES_DEV === '1' && env.KOLES_AI_FAKE === '1';
