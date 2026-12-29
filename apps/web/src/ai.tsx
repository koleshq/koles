/**
 * AI v0 in the shell (ADR 0016 §4, [[ai-layer]] guardrail 2 “draft by default”): every AI request becomes a PLAN on a
 * confirmation screen — steps with checkboxes, Apply (Enter) / Cancel (Esc). Apply runs the kept steps as one
 * transaction; the shared undo toast of `@koles/client` (`useUndoToast`) offers “Undo” (button or ⌘Z) for the whole plan. The AI bar, the palette's “Ask AI: …”, a
 * multi-line paste and the inline assistant of module fields all come here through `useAi()`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Icon, AiHostProvider, aiApply, aiPlan, aiSuggest, pastedLines, useAi, useAiEnabled, useStore, useUndoToast, type AiHost, type AiPlan, type AiPlanOptions } from '@koles/client';

type Screen = { kind: 'idle' } | { kind: 'thinking'; text: string } | { kind: 'plan'; plan: AiPlan; keep: boolean[]; applying: boolean; error: string | null } | { kind: 'error'; text: string; message: string };
/**
 * Provides `useAi()` to everything inside and renders the confirmation screen; the undo toast is the shared one. On a server
 * without AI there is no host: `useAi()` is null and everything that asks through it is hidden.
 */
export function AiHostView({ children }: { children: ReactNode }) {
  return useAiEnabled() ? <Host>{children}</Host> : children;
}

function Host({ children }: { children: ReactNode }) {
  const store = useStore();
  const undoToast = useUndoToast();
  const [screen, setScreen] = useState<Screen>({ kind: 'idle' });
  const focusRef = useRef(new Map<symbol, string[]>());
  const abortRef = useRef<AbortController | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);

  const plan = useCallback(
    (text: string, opts: AiPlanOptions = {}) => {
      if (!text.trim()) return;
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const focus = [...new Set([...(opts.focus ?? []), ...[...focusRef.current.values()].flat()])];
      setScreen({ kind: 'thinking', text });
      aiPlan(store, text, { ...opts, focus }, ctrl.signal).then(
        (p) => !ctrl.signal.aborted && setScreen({ kind: 'plan', plan: p, keep: p.steps.map(() => true), applying: false, error: null }),
        (e: unknown) => !ctrl.signal.aborted && setScreen({ kind: 'error', text, message: (e as Error).message }),
      );
    },
    [store],
  );

  const host = useMemo<AiHost>(
    () => ({
      plan,
      suggest: async (text, focus) => (await aiSuggest(store, text, 'rephrase', focus)).text,
      focus: () => [...focusRef.current.values()].flat(),
      addFocus: (ids) => {
        const key = Symbol('focus');
        focusRef.current.set(key, ids);
        return () => void focusRef.current.delete(key);
      },
    }),
    [plan, store],
  );

  const close = useCallback(() => {
    abortRef.current?.abort();
    setScreen({ kind: 'idle' });
    const back = returnTo.current;
    if (back?.isConnected) back.focus();
  }, []);

  const apply = async () => {
    if (screen.kind !== 'plan' || screen.applying) return;
    const steps = screen.plan.steps.filter((_, i) => screen.keep[i]).map((s) => ({ command: s.command, input: s.input }));
    if (!steps.length) return close();
    setScreen({ ...screen, applying: true, error: null });
    try {
      await aiApply(store, screen.plan.runId, steps);
      close();
      undoToast?.show(screen.plan.runId, `Applied AI plan · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`); // an applied plan is a command transaction: txId = runId
    } catch (e) {
      setScreen({ ...screen, applying: false, error: (e as Error).message });
    }
  };

  return (
    <AiHostProvider value={host}>
      {children}
      {screen.kind !== 'idle' && <PlanScreen screen={screen} setScreen={setScreen} onApply={() => void apply()} onClose={close} />}
    </AiHostProvider>
  );
}

function PlanScreen({ screen, setScreen, onApply, onClose }: { screen: Exclude<Screen, { kind: 'idle' }>; setScreen: (s: Screen) => void; onApply: () => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    (primary.current ?? box.current)?.focus();
  }, [screen.kind]);

  const plan = screen.kind === 'plan' ? screen : null;
  const kept = plan ? plan.keep.filter(Boolean).length : 0;

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      if (e.target instanceof HTMLButtonElement) return; // Enter on Cancel cancels, on Apply applies — natively
      e.preventDefault();
      e.stopPropagation();
      if (plan && plan.plan.steps.length) onApply();
      else onClose();
    } else if (plan && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const boxes = [...(box.current?.querySelectorAll<HTMLInputElement>('input[type=checkbox]') ?? [])];
      const i = boxes.indexOf(document.activeElement as HTMLInputElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % boxes.length : (i <= 0 ? boxes.length : i) - 1;
      boxes[next]?.focus();
    } else if (e.key === 'Tab') {
      // keep the focus inside the dialog
      const all = [...(box.current?.querySelectorAll<HTMLElement>('input,button:not([disabled])') ?? [])];
      if (!all.length) return;
      const i = all.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && i <= 0) {
        e.preventDefault();
        all.at(-1)!.focus();
      } else if (!e.shiftKey && i === all.length - 1) {
        e.preventDefault();
        all[0]!.focus();
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-zinc-900/20 px-4 pt-[14vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby="ai-plan-title" tabIndex={-1} data-testid="ai-plan" data-state={screen.kind} onKeyDown={onKeyDown} className="w-full max-w-xl overflow-hidden rounded-xl border border-zinc-200 bg-white text-sm shadow-2xl outline-none">
        <div className="flex items-baseline gap-2 border-b border-zinc-100 px-4 py-3">
          <Icon name="ai" size={16} className="self-center text-copper-500" />
          <h2 id="ai-plan-title" className="font-medium">
            {screen.kind === 'thinking' ? 'Thinking…' : screen.kind === 'error' ? 'AI could not make a plan' : plan!.plan.steps.length ? 'Review the plan' : 'Nothing to apply'}
          </h2>
          {plan && (
            <span className="ml-auto text-[11px] text-zinc-400" data-testid="ai-provider">
              {plan.plan.provider} · {plan.plan.model}
            </span>
          )}
        </div>
        {screen.kind === 'thinking' && <p className="truncate px-4 py-3 text-zinc-500">“{screen.text}”</p>}
        {screen.kind === 'error' && (
          <p className="px-4 py-3 text-red-600" data-testid="ai-error">
            {screen.message}
          </p>
        )}
        {plan && (
          <>
            {plan.plan.message && (
              <p className="px-4 pt-3 text-zinc-600" data-testid="ai-message">
                {plan.plan.message}
              </p>
            )}
            {!!plan.plan.steps.length && (
              <ul className="max-h-[50vh] overflow-auto py-2" data-testid="ai-steps">
                {plan.plan.steps.map((s, i) => (
                  <li key={i}>
                    <label data-testid="ai-step" data-command={s.command} className="flex cursor-pointer items-center gap-2 px-4 py-1.5 hover:bg-zinc-50 has-[:focus-visible]:bg-copper-50">
                      <input
                        type="checkbox"
                        checked={plan.keep[i]}
                        aria-label={s.summary}
                        onChange={() => setScreen({ ...plan, keep: plan.keep.map((k, j) => (j === i ? !k : k)) })}
                        className="size-4 accent-copper-600"
                      />
                      <span className={plan.keep[i] ? '' : 'text-zinc-400 line-through'}>{s.summary}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            {plan.error && (
              <p className="px-4 pb-2 text-red-600" data-testid="ai-error">
                {plan.error}
              </p>
            )}
          </>
        )}
        <div className="flex items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50 px-4 py-2 text-xs text-zinc-500">
          <span>{plan?.plan.steps.length ? 'Space toggles a step · nothing is written until you apply' : ''}</span>
          <div className="flex gap-2">
            <button type="button" data-testid="ai-cancel" onClick={onClose} className="rounded px-2 py-1 text-zinc-700 hover:bg-zinc-200">
              {plan?.plan.steps.length ? 'Cancel' : 'Close'} <kbd className="text-zinc-400">Esc</kbd>
            </button>
            {!!plan?.plan.steps.length && (
              <button ref={primary} type="button" data-testid="ai-apply" disabled={!kept || plan.applying} onClick={onApply} className="rounded bg-primary px-2.5 py-1 font-medium text-on-primary disabled:opacity-50">
                {plan.applying ? 'Applying…' : `Apply ${kept}`} <kbd className="opacity-70">↵</kbd>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The bar above every module screen: a request → the plan screen. A multi-line paste is taken as a list of items. */
export function AiBar() {
  const ai = useAi();
  const [prompt, setPrompt] = useState('');
  const send = (text = prompt) => {
    if (!ai || !text.trim()) return;
    ai.plan(text);
    setPrompt('');
  };
  const onPaste = (e: ReactClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData('text/plain');
    if (!ai || !pastedLines(text)) return;
    e.preventDefault();
    ai.plan(text, { intent: 'items' });
  };
  if (!ai) return <div className="h-full border-b border-zinc-200 bg-white" />; // the top controls keep their line
  return (
    <div className="flex items-center gap-2 border-b border-zinc-200 bg-white px-4 py-2">
      <Icon name="ai" size={16} className="text-copper-500" />
      <input
        data-testid="ai-input"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && send()}
        onPaste={onPaste}
        placeholder="Ask AI — e.g. “create a task to call the bank tomorrow”, or paste a list. You confirm before anything changes."
        className="flex-1 bg-transparent text-sm outline-none"
      />
    </div>
  );
}
