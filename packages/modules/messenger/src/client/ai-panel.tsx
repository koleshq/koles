/**
 * AI in the messenger's pane (M3; ADR 0018 §4, ADR 0011; mod-messenger-ux «AI в интерфейсе — рядом, а не поперёк»;
 * prototype `views/SidePanel.tsx#AIPanel`, `ai/service.ts#atAi`):
 *
 *   ⌘J panel      a side panel of THIS pane (W1: each pane has its own), opened by ⌘J (the shortcut registry, scope pane —
 *                 never a listener on `window`) or “✦ Ask AI” in a channel's header. Q&A in the caller's own rights
 *                 (personal context, ADR 0011 §1) over the open conversation or everything they can access; each answer
 *                 with its citations (a click opens the source — a message of a channel scrolls to it and flashes, M1
 *                 `?m=`) and the source badge (D32: the server picks the provider).
 *   @ai           a message of mine with `@ai …` in a channel, once the server has it → `POST /v1/ai/ask { post: true }`
 *                 (D52): the server answers for everyone in the channel — in the intersection of their rights — and posts
 *                 the answer as my message with `source: 'ai'`, once (a second tab or a retry gets the same one).
 *   the answer    under that message: the badge, the shared-context notice (ADR 0011 §3) and its citations — the `cards`
 *                 slot for the question it answers (`core.related {kind: 'ai_answer'}`), so it shows wherever the message
 *                 is drawn: a feed, a topic, a thread, a task's discussion.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Icon,
  AiAnswerView,
  AiSourceBadge,
  Citations,
  SharedContextNotice,
  aiAsk,
  useAiEnabled,
  useModulePath,
  useRelations,
  useShortcut,
  useSlots,
  useStore,
  type AiAnswer,
  type AiCitation,
  type SyncStore,
} from '@koles/client';
import { asksAi } from '../domain/needs-you.ts';
import { route, useChannels, type Channel } from './model.ts';
import { channelOfDiscussion, type MineHandler } from './after-send.ts';

/* ------------------------------------------------------------------ @ai: the server answers and posts (D52) */

/** Questions already handed to the server by this page (the server keeps the real once-only). */
const asked = new Set<string>();

/** `@ai` in a message of mine in a channel, once the server has it: the server answers for the channel and posts it. */
export const askAi: MineHandler = async (store, me, sent, m) => {
  if (me.ai?.enabled === false) return;
  const discussionId = m.data.discussionId;
  if (sent.kind !== 'post' || !discussionId || !asksAi(m.data.body) || m.data.source === 'ai' || asked.has(m.id)) return;
  const c = channelOfDiscussion(store, discussionId);
  if (!c || c.archived) return;
  asked.add(m.id);
  // a new top-level message of a `threads` channel is a topic: the answer goes into it
  const thread = c.kind === 'channel' && c.mode === 'threads' && !m.data.parentId;
  await postAtAi(store, discussionId, m.id, thread);
};

export function postAtAi(store: SyncStore, discussionId: string, messageId: string, thread: boolean) {
  return store.http<AiAnswer & { posted: { messageId: string }; replayed: boolean }>('POST', '/v1/ai/ask', { post: true, discussionId, messageId, ...(thread ? { thread } : {}) });
}

/** What the relation from an answer to its question carries (the server's `AiAnswerMeta`). */
interface AnswerMeta {
  kind: 'ai_answer';
  source: string;
  model: string;
  found: boolean;
  shared: boolean;
  viewers: number;
  citations: AiCitation[];
}

/**
 * The `cards` slot for `core.message`: under an AI answer (its `ai_answer` relation points at the question), the source
 * badge, the notice “visible to everyone · answers within shared access of channel members” and the citations.
 */
export function AiAnswerCard({ id }: { id: string }) {
  const rels = useRelations(id);
  const open = useOpenSource();
  const meta = rels.find((r) => r.toId === id && r.meta?.kind === 'ai_answer')?.meta as AnswerMeta | undefined;
  if (!meta) return null;
  return (
    <div className="max-w-[560px] rounded-lg border border-copper-100 bg-copper-50/40 px-2.5 py-1.5" data-testid="ai-reply" data-found={meta.found} data-source={meta.source}>
      <div className="flex flex-wrap items-center gap-2">
        <AiSourceBadge source={meta.source} model={meta.model} />
        <SharedContextNotice viewers={meta.viewers} />
      </div>
      <Citations citations={meta.citations} onOpen={open} />
    </div>
  );
}

/**
 * A citation opens its source: a message of a channel — the channel (or topic) at it, scrolled and flashed (M1 `?m=`), in
 * this pane when `here` navigates the messenger's own screen; anything else where its module shows it.
 */
export function useOpenSource(here?: (sub: string) => void): (c: AiCitation) => void {
  const store = useStore();
  const host = useSlots();
  return useCallback(
    (c: AiCitation) => {
      if (c.messageId && channelOfDiscussion(store, c.entityId)) {
        if (here) here(`go/${c.messageId}`);
        else host.open(c.messageId);
      } else host.open(c.entityId);
    },
    [store, host, here],
  );
}

/* ------------------------------------------------------------------ the ⌘J panel */

interface PanelApi {
  open: boolean;
  toggle: () => void;
  close: () => void;
}

const PanelCtx = createContext<PanelApi | null>(null);

/** The panel of this pane (null outside the messenger's screen and on a server without AI). */
export const useAiPanel = () => useContext(PanelCtx);

/** The messenger's screen with its AI panel on the right; ⌘J opens and closes it in the focused pane. */
export function AiPanelHost({ children }: { children: ReactNode }) {
  const enabled = useAiEnabled();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((o) => !o), []);
  const close = useCallback(() => setOpen(false), []);
  useShortcut(
    'mod+j',
    () => {
      toggle();
      return true;
    },
    { scope: 'pane', inInputs: true, label: 'Ask AI', group: 'Messages', enabled },
  );
  const api = useMemo(() => (enabled ? { open, toggle, close } : null), [enabled, open, toggle, close]);
  return (
    <PanelCtx.Provider value={api}>
      <div className="flex h-full min-h-0">
        <div className="h-full min-w-0 flex-1">{children}</div>
        {enabled && open && <AiPanel onClose={close} />}
      </div>
    </PanelCtx.Provider>
  );
}

interface Item {
  n: number;
  question: string;
  scope: string | null;
  where: string;
  state: { status: 'busy' } | { status: 'done'; answer: AiAnswer } | { status: 'error'; error: string };
}

const SUGGESTIONS = ['What did we decide last week?', 'What is blocking the launch?', 'Who is working on pricing?'];
const HERE = 'Summarize this conversation since yesterday';

/** The conversation the pane shows (a channel or a topic of it), if any. */
function useConversation(): Channel | null {
  const path = useModulePath();
  const channels = useChannels();
  const r = route(path.segments);
  return r.kind === 'channel' || r.kind === 'topic' ? (channels.byId.get(r.id) ?? null) : null;
}

const nameOf = (c: Channel) => (c.kind === 'dm' ? 'this conversation' : `#${c.name}`);

export function AiPanel({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const path = useModulePath();
  const here = useConversation();
  const navigate = useCallback((sub: string) => path.navigate(sub), [path]);
  const open = useOpenSource(navigate);
  const [items, setItems] = useState<Item[]>([]);
  const [q, setQ] = useState('');
  const [everywhere, setEverywhere] = useState(false);
  const seq = useRef(0);
  const ctrls = useRef(new Map<number, AbortController>());
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    input.current?.focus();
    const all = ctrls.current;
    return () => all.forEach((c) => c.abort());
  }, []);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [items]);

  const scope = here && !everywhere ? here.discussionId : null;
  const where = here && !everywhere ? nameOf(here) : 'everything you can access';

  const run = (n: number, question: string, sc: string | null) => {
    ctrls.current.get(n)?.abort();
    const ctrl = new AbortController();
    ctrls.current.set(n, ctrl);
    const set = (state: Item['state']) => setItems((xs) => xs.map((x) => (x.n === n ? { ...x, state } : x)));
    aiAsk(store, question, sc ? { scope: sc } : {}, ctrl.signal).then(
      (answer) => !ctrl.signal.aborted && set({ status: 'done', answer }),
      (e: unknown) => !ctrl.signal.aborted && set({ status: 'error', error: (e as Error).message }),
    );
  };

  const ask = (text: string) => {
    const question = text.trim();
    if (!question) return;
    const n = ++seq.current;
    setItems((xs) => [...xs, { n, question, scope, where, state: { status: 'busy' } }]);
    setQ('');
    run(n, question, scope);
  };

  return (
    <aside className="flex h-full w-[min(380px,45%)] min-w-[300px] shrink-0 flex-col border-l border-zinc-200 bg-white" data-testid="ai-panel" aria-label="Ask AI">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-200 px-3">
        <Icon name="ai" size={16} className="text-copper-500" />
        <span className="text-[13px] font-semibold">Ask Koles AI</span>
        <span className="flex-1" />
        {items.length > 0 && (
          <button type="button" onClick={() => setItems([])} className="rounded px-1.5 text-[11.5px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="ai-panel-clear">
            Clear
          </button>
        )}
        <button type="button" onClick={onClose} aria-label="Close the AI panel" title="Close (⌘J)" className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" data-testid="ai-panel-close">
          <Icon name="x" size={16} />
        </button>
      </div>
      {here && (
        <div className="flex shrink-0 items-center gap-1 border-b border-zinc-100 px-3 py-1.5 text-[11.5px]" role="radiogroup" aria-label="What to ask about" data-testid="ai-panel-scope">
          {[
            { on: !everywhere, label: nameOf(here), set: false },
            { on: everywhere, label: 'Everything', set: true },
          ].map((o) => (
            <button
              key={o.label}
              type="button"
              role="radio"
              aria-checked={o.on}
              onClick={() => setEverywhere(o.set)}
              className={`rounded-full px-2 py-0.5 ${o.on ? 'bg-copper-50 font-medium text-copper-700 ring-1 ring-copper-200' : 'text-zinc-500 hover:bg-zinc-100'}`}
              data-testid={o.set ? 'ai-panel-scope-all' : 'ai-panel-scope-here'}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-3 py-3" data-testid="ai-panel-items">
        {items.length === 0 && (
          <div className="pt-1" data-testid="ai-panel-empty">
            <p className="text-[12.5px] text-zinc-500">Answers use everything you can access and always cite their sources.</p>
            <div className="mt-3 text-[11.5px] font-medium text-zinc-400">Try</div>
            <div className="mt-1.5 flex flex-col items-start gap-1.5">
              {[...SUGGESTIONS, ...(here ? [HERE] : [])].map((s) => (
                <button key={s} type="button" onClick={() => ask(s)} className="rounded-md border border-zinc-200 px-2.5 py-1.5 text-left text-[12.5px] hover:border-copper-200 hover:bg-copper-50/50" data-testid="ai-panel-suggestion">
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {items.map((it) => (
          <div key={it.n} className="mb-5" data-testid="ai-panel-item" data-status={it.state.status}>
            <div className="ml-auto w-fit max-w-[90%] rounded-lg bg-zinc-100 px-3 py-1.5 text-[13px]" data-testid="ai-panel-question">
              {it.question}
            </div>
            <div className="mt-1 text-right text-[10.5px] text-zinc-400">about {it.where}</div>
            <div className="mt-2">
              {it.state.status === 'busy' && <div className="text-[12.5px] text-zinc-500">Searching messages, tasks and decisions…</div>}
              {it.state.status === 'error' && (
                <div className="text-[12.5px] text-red-600" data-testid="ai-panel-error">
                  Couldn’t answer: {it.state.error}{' '}
                  <button type="button" className="underline" onClick={() => run(it.n, it.question, it.scope)}>
                    Retry
                  </button>
                </div>
              )}
              {it.state.status === 'done' && <AiAnswerView answer={it.state.answer} onOpen={open} />}
            </div>
          </div>
        ))}
      </div>
      <form
        className="shrink-0 px-3 pb-3"
        onSubmit={(e) => {
          e.preventDefault();
          ask(q);
        }}
      >
        <div className="flex items-end gap-1.5 rounded-lg border border-zinc-300 bg-white p-1.5 focus-within:border-copper-400">
          <textarea
            ref={input}
            rows={1}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                ask(q);
              }
            }}
            placeholder="Ask about decisions, tasks, people…"
            aria-label="Ask AI"
            className="max-h-24 min-h-7 flex-1 resize-none bg-transparent px-1.5 py-1 text-[13px] outline-none placeholder:text-zinc-400"
            data-testid="ai-panel-input"
          />
          <button type="submit" disabled={!q.trim()} aria-label="Ask" className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-on-primary disabled:bg-zinc-100 disabled:text-zinc-400" data-testid="ai-panel-send">
            <Icon name="arrowUp" size={16} />
          </button>
        </div>
        <div className="mt-1.5 px-1 text-[11px] text-zinc-400"><Icon name="shield" size={12} /> Scope: your access — {where}</div>
      </form>
    </aside>
  );
}
