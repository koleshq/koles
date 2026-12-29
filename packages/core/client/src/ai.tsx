/**
 * AI v1 (ADR 0018 §4): `useAiAsk` — an answer with citations (personal, or shared with everyone who reads the scope),
 * `useCatchup` — what happened in a discussion since a moment; the answer UI (citations, source badge, the shared-context
 * notice) is in `./ai/citations.tsx` and `./ai/source-badge.tsx`. Extraction is a plan: `ai.plan(text, { intent: 'extract',
 * sources: [messageId] })` opens the same confirmation screen.
 *
 * AI v0 in the browser (ADR 0016 §4). The shell owns the confirmation screen (plan → Apply / Cancel → “Applied AI plan · N steps · Undo”);
 * modules reach it through `useAi()` and put the inline assistant into their fields with `useInlineAssist()`. Nothing
 * here writes: a plan is applied only from the confirmation screen, a suggestion only lands in the field (which saves it
 * with its ordinary command).
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { useMe, useStore } from './react.tsx';
import type { SyncStore } from './store.ts';

/** `extract` — the action items of `sources` (messages) or of the text become the plan (ADR 0018 §4). */
export type AiIntent = 'auto' | 'items' | 'breakdown' | 'extract';

export interface AiPlanStep {
  command: string;
  input: Record<string, unknown>;
  summary: string;
}

export interface AiPlan {
  runId: string;
  provider: string;
  model: string;
  message: string;
  steps: AiPlanStep[];
  truncated: boolean;
  dropped: Array<{ command: string; reason: string }>;
}

export interface AiPlanOptions {
  /** Entities to put into the context explicitly (the open project, the note being edited). */
  focus?: string[];
  intent?: AiIntent;
  /** `extract`: the messages to extract from; the text, when it is a part of the single one, is the selection. */
  sources?: string[];
}

/** The person's calendar day — “tomorrow” means their tomorrow, not the server's. */
export function localToday(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const aiPlan = (store: SyncStore, text: string, opts: AiPlanOptions = {}, signal?: AbortSignal) =>
  store.http<AiPlan>('POST', '/v1/ai/plan', { text, focus: opts.focus?.length ? opts.focus : undefined, intent: opts.intent, sources: opts.sources?.length ? opts.sources : undefined, today: localToday() }, { signal });
export const aiApply = (store: SyncStore, runId: string, steps: Array<Pick<AiPlanStep, 'command' | 'input'>>) =>
  store.http<{ txId: string; results: unknown[]; seq: number | null }>('POST', '/v1/ai/apply', { runId, steps });
export const aiSuggest = (store: SyncStore, text: string, action: 'rephrase', focus?: string[]) =>
  store.http<{ text: string; provider: string; model: string }>('POST', '/v1/ai/suggest', { text, action, focus: focus?.length ? focus : undefined, today: localToday() });

/** What the shell offers to modules. */
export interface AiHost {
  /** Ask for a plan and show it on the confirmation screen. */
  plan(text: string, opts?: AiPlanOptions): void;
  /** Rewrite a field's text (inline assistant). */
  suggest(text: string, focus?: string[]): Promise<string>;
  /** What the modules on screen have registered as open/selected (`useAiFocus`). */
  focus(): string[];
  /** Register ids as focus until the returned function is called. */
  addFocus(ids: string[]): () => void;
}

const AiHostCtx = createContext<AiHost | null>(null);
export const AiHostProvider = AiHostCtx.Provider;

/** The shell's AI host; null outside a shell (a module rendered alone). */
export function useAi(): AiHost | null {
  return useContext(AiHostCtx);
}

/** Whether the server has AI: without it the modules draw none of their AI parts (buttons, chips, panels). */
export function useAiEnabled(): boolean {
  return useMe().ai?.enabled !== false;
}

/** While mounted, the given entities are the person's “current” objects for AI requests from the bar or the palette. */
export function useAiFocus(ids: ReadonlyArray<string | null | undefined>) {
  const ai = useAi();
  const key = ids.filter(Boolean).join(',');
  useEffect(() => (ai && key ? ai.addFocus(key.split(',')) : undefined), [ai, key]);
}

/** Multi-line text pasted into a single-line field: the lines, or null when it is one line (let the paste happen). */
export function pastedLines(text: string): string[] | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 1 ? lines : null;
}

type Action = { id: 'rephrase' | 'breakdown' | 'items'; label: string; hint: string };

export interface InlineAssistOptions {
  value: string;
  /** Put the accepted suggestion into the field. */
  onReplace: (text: string) => void;
  /** Context for the request (the project new tasks go into, the note being edited). */
  focus?: string[];
  /** Which plan actions make sense for this field; rephrase is always offered. */
  plans?: Array<'breakdown' | 'items'>;
  /** Where focus returns when the assistant closes. */
  fieldRef?: { current: HTMLElement | null };
  /** Which edge of its positioned parent the panel hangs from (default left). */
  align?: 'left' | 'right';
}

/**
 * The inline assistant of a field (ADR 0016 §4): ⌘J / Ctrl+J or the ✦ button → actions for the current text.
 * “Rephrase” shows the suggestion under the field — Enter replaces, Esc keeps; “Break down” / “Make tasks” open the
 * plan confirmation. Keyboard only is enough: ↑↓ choose, Enter runs, Esc closes and returns to the field.
 */
export function useInlineAssist(opts: InlineAssistOptions) {
  const ai = useAi();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const id = useId();

  const actions = useMemo<Action[]>(() => {
    const a: Action[] = [{ id: 'rephrase', label: 'Rephrase', hint: 'suggest a clearer wording' }];
    if (opts.plans?.includes('breakdown')) a.push({ id: 'breakdown', label: 'Break down into tasks', hint: 'a plan of subtasks' });
    if (opts.plans?.includes('items')) a.push({ id: 'items', label: 'Make tasks from the lines', hint: 'one task per line' });
    return a;
  }, [opts.plans]);

  const { fieldRef } = opts;
  const close = useCallback(() => {
    setOpen(false);
    setSuggestion(null);
    setError(null);
    setBusy(false);
    fieldRef?.current?.focus();
  }, [fieldRef]);

  const start = () => {
    if (!ai || !opts.value.trim()) return;
    setOpen(true);
    setActive(0);
    setSuggestion(null);
    setError(null);
  };

  useEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open, suggestion, busy]);

  const run = async (a: Action) => {
    if (!ai) return;
    const { value, focus } = opts;
    if (a.id === 'rephrase') {
      setBusy(true);
      setError(null);
      try {
        setSuggestion(await ai.suggest(value, focus));
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
      return;
    }
    close();
    ai.plan(value, { intent: a.id, focus });
  };

  const accept = () => {
    if (suggestion !== null) opts.onReplace(suggestion);
    close();
  };

  /** Call from the field's onKeyDown; true = the key was the assistant's. */
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (ai && (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      start();
      return true;
    }
    return false;
  };

  const onPanelKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (suggestion !== null) accept();
      else if (!busy) void run(actions[active]!);
    } else if (suggestion === null && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : actions.length - 1)) % actions.length);
    }
  };

  const button: ReactNode = ai ? (
    <button
      type="button"
      data-testid="assist-button"
      aria-label="AI assistant (⌘J)"
      title="AI assistant (⌘J)"
      aria-expanded={open}
      aria-controls={open ? id : undefined}
      disabled={!opts.value.trim()}
      onClick={() => (open ? close() : start())}
      className="shrink-0 rounded px-1.5 text-sm text-copper-500 hover:bg-copper-50 disabled:text-zinc-300"
    >
      <Icon name="ai" size={15} />
    </button>
  ) : null;

  const panel: ReactNode = open ? (
    <div
      id={id}
      ref={panelRef}
      tabIndex={-1}
      role={suggestion === null ? 'listbox' : 'dialog'}
      aria-label="AI assistant"
      aria-activedescendant={suggestion === null && !busy ? `${id}-${active}` : undefined}
      data-testid="assist-panel"
      onKeyDown={onPanelKey}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setOpen(false);
          setSuggestion(null);
        }
      }}
      className={`absolute top-full ${opts.align === 'right' ? 'right-0' : 'left-0'} z-30 mt-1 w-80 overflow-hidden rounded-md border border-zinc-200 bg-white text-sm shadow-lg outline-none`}
    >
      {busy && <div className="px-3 py-2 text-xs text-zinc-400"><Icon name="ai" size={12} /> thinking…</div>}
      {error && <div className="px-3 py-2 text-xs text-red-600">{error}</div>}
      {suggestion !== null ? (
        <div className="p-2" data-testid="assist-suggestion">
          <div className="mb-2 rounded bg-copper-50 px-2 py-1.5 whitespace-pre-wrap text-zinc-800" data-testid="assist-suggestion-text">
            {suggestion}
          </div>
          <div className="flex items-center justify-end gap-2 text-xs">
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={close} className="rounded px-2 py-1 text-zinc-600 hover:bg-zinc-100">
              Keep mine <kbd className="text-zinc-400">Esc</kbd>
            </button>
            <button type="button" data-testid="assist-accept" onMouseDown={(e) => e.preventDefault()} onClick={accept} className="rounded bg-primary px-2 py-1 font-medium text-on-primary">
              Replace <kbd className="opacity-70">↵</kbd>
            </button>
          </div>
        </div>
      ) : (
        !busy && (
          <ul className="py-1">
            {actions.map((a, i) => (
              <li
                key={a.id}
                id={`${id}-${i}`}
                role="option"
                aria-selected={i === active}
                data-testid="assist-action"
                data-action={a.id}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => void run(a)}
                className={`flex cursor-pointer items-baseline justify-between gap-3 px-3 py-1.5 ${i === active ? 'bg-copper-50 text-copper-900' : ''}`}
              >
                <span>
                  <Icon name="ai" size={13} /> {a.label}
                </span>
                <span className="text-[11px] text-zinc-400">{a.hint}</span>
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  ) : null;

  return { onKeyDown, button, panel, open };
}

/* ------------------------------------------------------------------ AI v1: ask and catch-up (ADR 0018 §4) */

/** Where a fact of an answer comes from: the object to open, the message when it is one, and the source's own words. */
export interface AiCitation {
  entityId: string;
  messageId?: string;
  type: string;
  title: string;
  quote: string;
}

export interface AiAnswer {
  /** `[n]` marks citation n (1-based). */
  answer: string;
  citations: AiCitation[];
  /** False: “not found” — the answer says so and cites nothing. */
  found: boolean;
  /** `fake` | `anthropic` — the source badge (D32: the server picks the provider, the client has no switch). */
  source: string;
  model: string;
  /** Shown to everyone who reads the scope: the shared-context notice goes with it (ADR 0011 §3). */
  shared: boolean;
  viewers: number;
}

export interface AiAskOptions {
  /** The discussion or object the question is asked in. */
  scope?: string;
  /** Everyone who reads the scope will see the answer (`@ai` in a channel): only what all of them may read is used. */
  shared?: boolean;
}

export interface AiCatchupPoint {
  text: string;
  citations: AiCitation[];
}

export interface AiCatchup {
  /** A heading line and `- point [n]` lines. */
  summary: string;
  points: AiCatchupPoint[];
  citations: AiCitation[];
  count: number;
  since: string | null;
  discussionId: string | null;
  source: string;
  model: string;
}

export interface AiCatchupOptions {
  /** ISO instant — the person's “last read”; without it, the last `limit` messages. */
  since?: string;
  limit?: number;
}

export const aiAsk = (store: SyncStore, question: string, opts: AiAskOptions = {}, signal?: AbortSignal) =>
  store.http<AiAnswer>('POST', '/v1/ai/ask', { question, scope: opts.scope, shared: opts.shared || undefined, today: localToday() }, { signal });
export const aiCatchup = (store: SyncStore, discussionId: string | undefined, opts: AiCatchupOptions = {}, signal?: AbortSignal) =>
  store.http<AiCatchup>('POST', '/v1/ai/catchup', { discussionId, since: opts.since, limit: opts.limit }, { signal });

type Request<T> = { status: 'idle' } | { status: 'busy' } | { status: 'done'; value: T } | { status: 'error'; error: string };

/** One request at a time: a newer call aborts the older one; unmount aborts. */
function useRequest<T>() {
  const [state, setState] = useState<Request<T>>({ status: 'idle' });
  const ctrl = useRef<AbortController | null>(null);
  useEffect(() => () => ctrl.current?.abort(), []);
  const start = useCallback(async (fn: (signal: AbortSignal) => Promise<T>): Promise<T | null> => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setState({ status: 'busy' });
    try {
      const value = await fn(c.signal);
      if (!c.signal.aborted) setState({ status: 'done', value });
      return c.signal.aborted ? null : value;
    } catch (e) {
      if (!c.signal.aborted) setState({ status: 'error', error: (e as Error).message });
      return null;
    }
  }, []);
  const reset = useCallback(() => {
    ctrl.current?.abort();
    setState({ status: 'idle' });
  }, []);
  return { state, start, reset };
}

/**
 * Ask AI (⌘J panel, `@ai` in a channel): `ask(question, { scope, shared })` → the answer with citations. Writes nothing —
 * posting a shared answer into a discussion is the caller's own `core.message.post` with `source: 'ai'`.
 */
export function useAiAsk() {
  const store = useStore();
  const { state, start, reset } = useRequest<AiAnswer>();
  const ask = useCallback((question: string, opts: AiAskOptions = {}) => (question.trim() ? start((signal) => aiAsk(store, question.trim(), opts, signal)) : Promise.resolve(null)), [store, start]);
  return {
    ask,
    reset,
    status: state.status,
    busy: state.status === 'busy',
    answer: state.status === 'done' ? state.value : null,
    error: state.status === 'error' ? state.error : null,
  };
}

/**
 * Catch-up of a discussion (or of every discussion, without an id): `run()` asks, `auto` asks whenever the discussion or
 * `since` changes. Personal context — the caller's rights.
 */
export function useCatchup(discussionId: string | undefined, opts: AiCatchupOptions & { auto?: boolean } = {}) {
  const store = useStore();
  const { state, start, reset } = useRequest<AiCatchup>();
  const { since, limit, auto } = opts;
  const run = useCallback((over: AiCatchupOptions = {}) => start((signal) => aiCatchup(store, discussionId, { since, limit, ...over }, signal)), [store, start, discussionId, since, limit]);
  useEffect(() => {
    if (auto) void run();
  }, [auto, run]);
  return {
    run,
    reset,
    status: state.status,
    busy: state.status === 'busy',
    catchup: state.status === 'done' ? state.value : null,
    error: state.status === 'error' ? state.error : null,
  };
}
