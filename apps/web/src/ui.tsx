/**
 * Small pieces of the shell's chrome (W2): a popover next to its button, a menu row.
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

/* ------------------------------------------------------------------ a popover */

/**
 * A panel next to its button: closes on Escape (focus back to the button) and on a press outside. The first focusable
 * control inside takes the focus when it opens — the menu is keyboard-reachable.
 */
export function Popover({ open, onClose, className = '', children, label, testId, anchor }: { open: boolean; onClose: () => void; className?: string; children: ReactNode; label: string; testId?: string; anchor: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) onClose();
    };
    addEventListener('mousedown', down);
    ref.current?.querySelector<HTMLElement>('button:not([disabled]), a[href], input, [tabindex="0"]')?.focus({ preventScroll: true });
    return () => removeEventListener('mousedown', down);
  }, [open, onClose, anchor]);
  if (!open) return null;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      data-testid={testId}
      className={`absolute z-40 rounded-lg border border-line bg-elevated p-1.5 text-[13px] text-fg shadow-pop ${className}`}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        onClose();
        anchor.current?.focus({ preventScroll: true });
      }}
    >
      {children}
    </div>
  );
}

/** A row of a menu. */
export function MenuItem({ icon, children, hint, onClick, testId, danger }: { icon?: ReactNode; children: ReactNode; hint?: string; onClick: () => void; testId?: string; danger?: boolean }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} className={`flex h-(--nav-row-h) w-full items-center gap-2 rounded-md px-2 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none ${danger ? 'text-red-700' : ''}`}>
      <span className="flex w-4 justify-center text-muted">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint && <kbd className="font-sans text-[11px] text-muted">{hint}</kbd>}
    </button>
  );
}
