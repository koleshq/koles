/**
 * Toasts a module raises — from its screen or from its `background` (module-contract, ADR 0017), e.g. a reminder that went
 * off while another module is open. The shell mounts one `ToastsProvider` per space and draws the stack (bottom right,
 * the last three); a module calls `useToasts()?.show(...)` and never draws an overlay of its own over the shell.
 * Undo of a command transaction has its own toast (`useUndoToast`).
 */
import { Icon, type IconName } from './icons.tsx';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

/** How long a toast stays up unless it says otherwise. */
export const TOAST_MS = 15_000;
const MAX_SHOWN = 3;

export interface ToastItem {
  /** Stable id: showing the same id again replaces that toast. */
  id: string;
  text: string;
  icon?: IconName;
  /** One action, e.g. “Open”; the toast closes after it runs. */
  action?: { label: string; run: () => void };
  /** `data-testid` of the toast (default `toast-item`). */
  testId?: string;
  /** How long it stays up, ms (default `TOAST_MS`). */
  ttlMs?: number;
}

export interface ToastsApi {
  show(t: ToastItem): void;
  dismiss(id: string): void;
}

const ToastsCtx = createContext<ToastsApi | null>(null);

type Shown = ToastItem & { until: number };

/** Provides `useToasts()` and renders the stack. The shell mounts it once per space. */
export function ToastsProvider({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<Shown[]>([]);
  const dismiss = useCallback((id: string) => setShown((s) => s.filter((x) => x.id !== id)), []);
  const api = useMemo<ToastsApi>(
    () => ({
      show: (t) => setShown((s) => [...s.filter((x) => x.id !== t.id), { ...t, until: Date.now() + (t.ttlMs ?? TOAST_MS) }].slice(-MAX_SHOWN)),
      dismiss,
    }),
    [dismiss],
  );

  useEffect(() => {
    if (!shown.length) return undefined;
    const next = Math.min(...shown.map((x) => x.until));
    const t = setTimeout(() => setShown((s) => s.filter((x) => x.until > Date.now())), Math.max(0, next - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [shown]);

  return (
    <ToastsCtx.Provider value={api}>
      {children}
      {shown.length > 0 && (
        <div className="fixed right-4 bottom-16 z-40 flex flex-col gap-2" data-testid="toasts">
          {shown.map((x) => (
            <div key={x.id} role="status" className="flex max-w-sm items-center gap-2 rounded-md bg-zinc-900 px-3 py-2 text-[13px] text-white shadow-lg" data-testid={x.testId ?? 'toast-item'}>
              {x.icon && <Icon name={x.icon} size={16} />}
              <span className="min-w-0 flex-1 truncate" title={x.text}>
                {x.text}
              </span>
              {x.action && (
                <button
                  type="button"
                  onClick={() => {
                    dismiss(x.id);
                    x.action!.run();
                  }}
                  className="rounded px-1.5 py-0.5 font-medium text-copper-300 hover:bg-zinc-800"
                >
                  {x.action.label}
                </button>
              )}
              <button type="button" aria-label="dismiss" onClick={() => dismiss(x.id)} className="text-zinc-500 hover:text-zinc-300">
                <Icon name="x" size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </ToastsCtx.Provider>
  );
}

/** The shell's toasts (null outside a shell — a module rendered alone). */
export function useToasts(): ToastsApi | null {
  return useContext(ToastsCtx);
}
