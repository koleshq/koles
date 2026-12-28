/**
 * The `?` window (W2, ADR 0018 §7 «Диалог `?` показывает весь реестр»; prototype `components/ShortcutsDialog.tsx`):
 * every row of the shortcut registry — `shortcuts.list()` — grouped. The shell's and the workspace's keys come with their
 * handlers (`useShortcut(…, { label, group })`), a module's own dispatcher documents its keys (`useShortcutDocs`) and gets
 * a section of its own (`data-testid="<module>-help"`, while its screen is open). One row per entry of the list.
 *
 * Opened by `?` (not while typing), the rail's keyboard button, the profile menu and the palette; Esc closes it and the
 * focus goes back to where it was.
 */
import { useEffect, useRef } from 'react';
import { isMacPlatform, useShortcutList, type ClientModule, type ShortcutEntry } from '@koles/client';
import { RailIcon } from './ui.tsx';
import { useUi } from './theme.tsx';

const NAMES: Record<string, string> = {
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Period: '.',
  Slash: '/',
  Enter: '↵',
  Escape: 'Esc',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Space: 'Space',
  Tab: 'Tab',
};

/** `mod+shift+Enter` → `⌘⇧↵` on a Mac, `Ctrl+Shift+↵` elsewhere. */
export function formatCombo(combo: string, mac = isMacPlatform()): string {
  const parts = combo.split('+');
  const key = parts.pop()!;
  const k = NAMES[key] ?? key.replace(/^(Key|Digit|Numpad)/, '').replace(/^./, (c) => c.toUpperCase());
  const mods = parts.map((p) => {
    const m = p.toLowerCase();
    if (mac) return { mod: '⌘', meta: '⌘', ctrl: '⌃', alt: '⌥', shift: '⇧' }[m] ?? p;
    return { mod: 'Ctrl+', meta: 'Win+', ctrl: 'Ctrl+', alt: 'Alt+', shift: 'Shift+' }[m] ?? `${p}+`;
  });
  return `${mods.join('')}${k}`;
}

/** The combos of a row as people read them: digits collapsed (`⌥1…9`), each written once, at most three. */
export function formatKeys(e: Pick<ShortcutEntry, 'keys' | 'display'>, mac = isMacPlatform()): string[] {
  if (e.display) return [...e.keys];
  const out: string[] = [];
  for (const c of e.keys) {
    const f = formatCombo(c.replace(/Digit[1-9]$/, 'Digit1…9'), mac);
    if (!out.includes(f)) out.push(f);
  }
  return out.slice(0, 3);
}

/** The registry's rows grouped: the shell's groups first (in the order met), then one section per documenting module. */
export function groupShortcuts(list: ShortcutEntry[]): Array<{ source: string | null; groups: Array<{ name: string; rows: ShortcutEntry[] }> }> {
  const sections = new Map<string | null, Map<string, ShortcutEntry[]>>();
  for (const e of list) {
    const s = e.source ?? null;
    if (!sections.has(s)) sections.set(s, new Map());
    const g = sections.get(s)!;
    const name = e.group ?? 'General';
    g.set(name, [...(g.get(name) ?? []), e]);
  }
  return [...sections.entries()]
    .toSorted(([a], [b]) => (a === null ? -1 : b === null ? 1 : 0))
    .map(([source, groups]) => ({ source, groups: [...groups.entries()].map(([name, rows]) => ({ name, rows })) }));
}

declare global {
  interface Window {
    /** Dev builds only: the shortcut registry (e2e compares the window with it). */
    __kolesShortcuts?: { list: () => ShortcutEntry[] };
  }
}

export function ShortcutsDialog({ modules }: { modules: Record<string, ClientModule> }) {
  const ui = useUi();
  if (!ui.shortcutsOpen) return null;
  return <Dialog modules={modules} onClose={() => ui.setShortcutsOpen(false)} />;
}

function Dialog({ modules, onClose }: { modules: Record<string, ClientModule>; onClose: () => void }) {
  const list = useShortcutList();
  const box = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLElement | null>(null);
  useEffect(() => {
    back.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box.current?.focus({ preventScroll: true });
    return () => {
      const el = back.current;
      if (el?.isConnected) el.focus({ preventScroll: true });
    };
  }, []);
  const sections = groupShortcuts(list);
  return (
    <div className="fixed inset-0 z-[65] flex items-start justify-center bg-zinc-900/25 p-4 pt-[8vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()} data-testid="shortcuts-backdrop">
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="kbd-title"
        tabIndex={-1}
        data-testid="shortcuts-dialog"
        data-count={list.length}
        className="flex max-h-[84vh] w-[680px] max-w-full flex-col overflow-hidden rounded-xl border border-line bg-elevated text-fg shadow-pop outline-none"
        onKeyDown={(e) => {
          if (e.key === 'Escape' || e.key === '?') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <span className="text-muted">{RailIcon.keyboard(16)}</span>
          <h2 id="kbd-title" className="text-[15px] font-semibold">
            Keyboard shortcuts
          </h2>
          <span className="flex-1" />
          <span className="text-[11.5px] text-muted">{list.length} shortcuts</span>
          <button type="button" onClick={onClose} className="rounded p-1 text-muted hover:bg-hover hover:text-fg" aria-label="Close" data-testid="shortcuts-close">
            {RailIcon.close(15)}
          </button>
        </div>
        <div className="overflow-y-auto px-4 pb-4">
          {sections.map(({ source, groups }) => (
            <div key={source ?? 'shell'} data-testid={source ? `${source}-help` : 'shell-help'}>
              {source && <h3 className="mt-5 text-[13px] font-semibold">{modules[source]?.title ?? source}</h3>}
              {groups.map((g) => (
                <section key={g.name} className="mt-3">
                  <div className="pb-1 text-[11px] font-semibold tracking-wide text-muted uppercase">{g.name}</div>
                  {g.rows.map((r, i) => (
                    <div key={`${r.label}-${i}`} className="grid grid-cols-[1fr_auto] items-center gap-3 border-t border-line py-1.5 text-[13px]" data-testid="shortcut-row">
                      <span>{r.label}</span>
                      <span className="flex flex-wrap justify-end gap-1">
                        {formatKeys(r).map((k) => (
                          <kbd key={k} className="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded border border-line bg-subtle px-1.5 font-sans text-[11.5px] font-medium whitespace-nowrap text-fg">
                            {k}
                          </kbd>
                        ))}
                      </span>
                    </div>
                  ))}
                </section>
              ))}
            </div>
          ))}
          <p className="mt-4 text-[11.5px] text-muted">Windows / Linux: Ctrl instead of ⌘, Alt instead of ⌥. A browser tab never receives ⌘W, ⌘T or ⌘1…9 — the ⌥ variants work everywhere.</p>
        </div>
      </div>
    </div>
  );
}
