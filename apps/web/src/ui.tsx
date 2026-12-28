/**
 * Small pieces of the shell's chrome (W2): the icons of the rail, the sidebar and the menus (16 px, the stroke follows
 * the text colour), a popover next to its button, a menu row.
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

/* ------------------------------------------------------------------ icons (16 px, the stroke follows the text) */

const svg = (d: ReactNode, size = 17) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);
export const RailIcon = {
  inbox: (s?: number) => svg(<><path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /></>, s),
  layouts: (s?: number) => svg(<><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 3v18M9 12h12" /></>, s),
  keyboard: (s?: number) => svg(<><rect x="2" y="6" width="20" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" /></>, s),
  sun: (s?: number) => svg(<><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></>, s),
  moon: (s?: number) => svg(<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z" />, s),
  users: (s?: number) => svg(<><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>, s),
  user: (s?: number) => svg(<><circle cx="12" cy="8" r="4" /><path d="M20 21a8 8 0 0 0-16 0" /></>, s),
  rows: (s?: number) => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 10h18M3 15h18" /></>, s),
  reset: (s?: number) => svg(<><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></>, s),
  gear: (s?: number) => svg(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></>, s),
  logout: (s?: number) => svg(<><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5M21 12H9" /></>, s),
  download: (s?: number) => svg(<><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5M12 15V3" /></>, s),
  search: (s?: number) => svg(<><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></>, s),
  panel: (s?: number) => svg(<><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M9 3v18" /></>, s),
  chevron: (s?: number) => svg(<path d="m6 9 6 6 6-6" />, s),
  close: (s?: number) => svg(<path d="M18 6 6 18M6 6l12 12" />, s),
  dev: (s?: number) => svg(<path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />, s),
};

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
