/**
 * One undo toast for everything that is undone as a command transaction (ADR 0017 §4): a module's bulk action
 * (`SyncStore.runBatch`), an applied AI plan, later files. After the action: “<what was done> · Undo” — the label is the
 * whole text (“Completed WEB-6”, “Moved WEB-9 to Cycle 1”), the toast adds no prefix; the button or ⌘Z /
 * Ctrl+Z (outside text fields) undoes it — while the toast is up, and after it hid as long as it is the last batch shown.
 * The undo is not optimistic: the toast says “Undoing…” until the server answered and the sync stream brought the
 * changes, then “Undone N”, or “Undone N, not undone M: …” with each object and why (changed by someone since, …).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { useStore } from './react.tsx';
import type { UndoResult } from './store.ts';

/** How long the toast stays up. */
export const UNDO_TOAST_MS = 20_000;

export type UndoToastState =
  | { kind: 'done'; txId: string; label: string; at: number; undoing: boolean }
  | { kind: 'undone'; text: string; at: number }
  | { kind: 'failed'; text: string; at: number };

export interface UndoToastApi {
  /**
   * Show “<label> · Undo” for a command transaction (`runBatch(...).txId`, an AI plan's runId). Pass the batch's
   * promise as `applied`: if the server refuses it, the toast turns into the refusal (its changes are already rolled back).
   * The label is the toast's whole text, a finished sentence in the past: “Completed WEB-6”, “3 tasks → Urgent”.
   */
  show(txId: string, label: string, applied?: Promise<unknown>): void;
  /** What ⌘Z does: undo the last shown transaction (no-op when there is none or it is already undone). */
  undoLast(): Promise<UndoResult | null>;
  /** The toast being shown, if any. */
  readonly current: UndoToastState | null;
}

/** A text someone else changed meanwhile: it is kept where it was written, for the person to choose (text-edit.tsx). */
export const NOT_SAVED = 'Not saved yet: someone else changed this text. Yours is kept: open it and choose which one stays.';

const UndoCtx = createContext<UndoToastApi | null>(null);

const changes = (n: number) => `${n} ${n === 1 ? 'change' : 'changes'}`;

/** The toast's text after an undo: “Undone 3 changes” or “Undone 1 change, not undone 2: “A” — reason; “B” — reason”. */
export function undoSummary(r: Pick<UndoResult, 'undone' | 'conflicts'>): string {
  const base = `Undone ${changes(r.undone.length)}`;
  if (!r.conflicts.length) return base;
  return `${base}, not undone ${r.conflicts.length}: ${r.conflicts.map((c) => `“${c.title}” — ${c.reason}`).join('; ')}`;
}

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);

/** Provides `useUndoToast()` to everything inside, renders the toast and owns ⌘Z. The shell mounts it once per space. */
export function UndoToastProvider({ children }: { children: ReactNode }) {
  const store = useStore();
  const [toast, setToast] = useState<UndoToastState | null>(null);
  const last = useRef<{ txId: string; label: string } | null>(null);
  const busy = useRef(false);

  const undo = useCallback(
    async (txId: string): Promise<UndoResult | null> => {
      if (busy.current) return null;
      busy.current = true;
      const label = last.current?.txId === txId ? last.current.label : 'Changes';
      setToast((t) => (t?.kind === 'done' && t.txId === txId ? { ...t, undoing: true } : { kind: 'done', txId, label, at: Date.now(), undoing: true }));
      try {
        const r = await store.undo(txId);
        if (last.current?.txId === txId) last.current = null;
        setToast({ kind: 'undone', text: undoSummary(r), at: Date.now() });
        return r;
      } catch (e) {
        setToast({ kind: 'failed', text: `Undo failed: ${(e as Error).message}`, at: Date.now() });
        return null;
      } finally {
        busy.current = false;
      }
    },
    [store],
  );

  const api = useMemo<UndoToastApi>(
    () => ({
      show: (txId, label, applied) => {
        last.current = { txId, label };
        setToast({ kind: 'done', txId, label, at: Date.now(), undoing: false });
        applied?.catch((e: unknown) => {
          if ((e as { code?: string }).code === 'undone') return; // undone before it left the device: the undo's own toast says so
          if (last.current?.txId === txId) last.current = null;
          setToast((t) => (t?.kind === 'done' && t.txId === txId ? { kind: 'failed', text: (e as { code?: string }).code === 'version_conflict' ? NOT_SAVED : `${(e as Error).message} — rolled back`, at: Date.now() } : t));
        });
      },
      undoLast: () => (last.current ? undo(last.current.txId) : Promise.resolve(null)),
      current: toast,
    }),
    [undo, toast],
  );

  // ⌘Z / Ctrl+Z undoes the last transaction — unless the person is typing in a field (that is the field's own undo).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z' || e.defaultPrevented) return;
      if (typing(e.target) || !last.current) return;
      e.preventDefault();
      void undo(last.current.txId);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo]);

  useEffect(() => {
    if (!toast || (toast.kind === 'done' && toast.undoing)) return undefined;
    const t = setTimeout(() => setToast((x) => (x === toast ? null : x)), UNDO_TOAST_MS - (Date.now() - toast.at));
    return () => clearTimeout(t);
  }, [toast]);

  return (
    <UndoCtx.Provider value={api}>
      {children}
      {toast && <UndoToast toast={toast} onUndo={() => toast.kind === 'done' && void undo(toast.txId)} onClose={() => setToast(null)} />}
    </UndoCtx.Provider>
  );
}

/** The shell's undo toast (null outside a shell — a module rendered alone). */
export function useUndoToast(): UndoToastApi | null {
  return useContext(UndoCtx);
}

/** The toast itself — `UndoToastProvider` renders it; exported for a surface that keeps its own state. */
export function UndoToast({ toast, onUndo, onClose }: { toast: UndoToastState; onUndo: () => void; onClose: () => void }) {
  return (
    <div role="status" data-testid="undo-toast" data-kind={toast.kind} className="fixed bottom-4 left-1/2 z-40 flex max-w-[90vw] -translate-x-1/2 items-center gap-3 rounded-md bg-zinc-900 px-3 py-2 text-sm text-white shadow-lg">
      <span className="max-w-xl truncate" title={toast.kind === 'done' ? toast.label : toast.text}>
        {toast.kind === 'done' ? toast.label : toast.text}
      </span>
      {toast.kind === 'done' && (
        <button type="button" data-testid="undo-toast-undo" disabled={toast.undoing} onClick={onUndo} className="rounded px-1.5 py-0.5 font-medium text-copper-300 hover:bg-zinc-800 disabled:opacity-50" title="Undo (⌘Z)">
          {toast.undoing ? 'Undoing…' : 'Undo'}
        </button>
      )}
      <button type="button" aria-label="dismiss" onClick={onClose} className="text-zinc-500 hover:text-zinc-300">
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}
