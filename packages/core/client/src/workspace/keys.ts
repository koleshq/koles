/**
 * The registry of keyboard shortcuts (ADR 0018 §7): `useShortcut(keys, handler, { scope })`. One `keydown` listener of the
 * core on `document` (bubble phase: after React's own handlers, so a popover that stops a key keeps it; before the
 * listeners on `window`, so a pane's ⌘Z runs before the shell's undo). **Modules never listen to `keydown` on
 * `window` / `document` themselves** — `scripts/check-boundaries.ts` refuses it.
 *
 *  - `scope: 'pane'` (default inside a pane) — fires only in the focused pane: the key's target is inside that pane, or
 *    nothing is focused (`body`). The same screen open in two panes reacts once, in the focused one.
 *  - `scope: 'global'` — fires wherever the focus is (the workspace's ⌘\, ⌘⇧↵, tabs, panes).
 *
 * Combos: `'j'`, `'shift+j'`, `'mod+a'` (⌘ on a Mac, Ctrl elsewhere), `'alt+Digit1'`, `'mod+alt+ArrowLeft'`,
 * `'Escape'`, `'Space'`, `'?'`; a key named like `KeyT` / `Digit1` / `BracketRight` / `Backslash` matches the physical
 * key (`event.code` — ⌥1 types “¡” on a Mac), any other key matches `event.key` (letters case-insensitively). `'*'` is
 * every key: for a module whose keyboard is one dispatcher (tasks) — it returns false (or does not `preventDefault`) for
 * what it does not take. Handlers run last-registered first (an open popover before the screen under it); the first one
 * that takes the key ends it and the key's default action is prevented.
 *
 * The `?` window (W2) lists the registry: every registration with a `label`, plus the keys a module's own dispatcher
 * takes, which it documents with `useShortcutDocs(source, entries)` (listed, never dispatched). A source documented by
 * two panes, or a labelled key registered by both, is listed once.
 */
import { createContext, createElement, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

export type ShortcutScope = 'pane' | 'global';

/** What a handler sees — a DOM `KeyboardEvent` (tests pass a plain object). */
export interface KeyEventLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
  defaultPrevented: boolean;
  preventDefault(): void;
}

/** `true` — taken; `false` — not mine; nothing — taken if the handler called `preventDefault()`. */
export type ShortcutHandler = (e: KeyboardEvent) => boolean | void;

export interface ShortcutOptions {
  /** Default: `'pane'` inside a pane, `'global'` outside one. */
  scope?: ShortcutScope;
  /** For the `?` window (W2): what it does, and its group. */
  label?: string;
  group?: string;
  /** Also while typing in a field (a combo with ⌘ usually is). */
  inInputs?: boolean;
  /** Off without unregistering. */
  enabled?: boolean;
}

/** A pane as the registry sees it: whether it is the focused one and whether a node is inside it. */
export interface ShortcutPane {
  id: string;
  isFocused(): boolean;
  contains(node: Node | null): boolean;
}

/** A key a module's dispatcher (`'*'`) takes, as the `?` window shows it (`keys` is already written for people: `J / K`). */
export interface ShortcutDoc {
  keys: string;
  label: string;
  group: string;
}

/** A row of the `?` window. `source` — the module that documented it (`display`: `keys[0]` is written for people). */
export interface ShortcutEntry {
  keys: readonly string[];
  label?: string;
  group?: string;
  scope: ShortcutScope;
  source?: string;
  display?: boolean;
}

interface Registration {
  id: number;
  combos: readonly string[];
  handler: ShortcutHandler;
  scope: ShortcutScope;
  pane: ShortcutPane | null;
  opts: ShortcutOptions;
}

export const isMacPlatform = () => typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform);

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'OS', 'Hyper', 'Super', 'AltGraph']);
/** The character of a physical key — for an event without `code` (synthetic, some automation). */
const CODE_CHARS: Record<string, string> = { BracketLeft: '[', BracketRight: ']', Backslash: '\\', Slash: '/', Backquote: '`', Minus: '-', Equal: '=', Comma: ',', Period: '.', Semicolon: ';', Quote: "'" };
const CODE_CHAR = (code: string) => CODE_CHARS[code] ?? code.replace(/^(Key|Digit|Numpad)/, '').toLowerCase();
const CODE_KEY = /^(Key[A-Z]|Digit\d|Numpad\d|Bracket(Left|Right)|Backslash|Slash|Backquote|Minus|Equal|Comma|Period|Semicolon|Quote)$/;

/** Whether `combo` is the key of event `e` — exact modifiers; ⇧ is ignored for a symbol key (`?` is ⇧/ on most layouts). */
export function matchCombo(combo: string, e: Pick<KeyEventLike, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>, mac = isMacPlatform()): boolean {
  if (combo === '*') return !MODIFIER_KEYS.has(e.key);
  const parts = combo.split('+');
  // `mod+shift++` would be odd; a literal plus is written `Plus`
  const keyName = parts.pop()!;
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const want = {
    meta: mods.has('meta') || (mods.has('mod') && mac),
    ctrl: mods.has('ctrl') || (mods.has('mod') && !mac),
    alt: mods.has('alt'),
    shift: mods.has('shift'),
  };
  if (e.metaKey !== want.meta || e.ctrlKey !== want.ctrl || e.altKey !== want.alt) return false;
  if (CODE_KEY.test(keyName)) return e.shiftKey === want.shift && (e.code ? e.code === keyName : e.key.toLowerCase() === CODE_CHAR(keyName));
  const k = keyName === 'Space' ? ' ' : keyName === 'Plus' ? '+' : keyName;
  const symbol = k.length === 1 && !/[a-z0-9]/i.test(k);
  if (!symbol && e.shiftKey !== want.shift) return false;
  return k.length === 1 ? e.key.toLowerCase() === k.toLowerCase() : e.key === k;
}

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && typeof el.tagName === 'string' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};
const isNothingFocused = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !el || el.tagName === 'BODY' || el.tagName === 'HTML' || (typeof document !== 'undefined' && (el as unknown) === document);
};

/** The registry. The app uses the default instance (`shortcuts`); tests make their own. */
export class ShortcutRegistry {
  private regs: Registration[] = [];
  private docs: Array<{ id: number; source: string; entries: readonly ShortcutDoc[] }> = [];
  private seq = 0;
  private listeners = new Set<() => void>();

  register(combos: string | readonly string[], handler: ShortcutHandler, opts: ShortcutOptions = {}, pane: ShortcutPane | null = null): () => void {
    const reg: Registration = { id: ++this.seq, combos: typeof combos === 'string' ? [combos] : combos, handler, scope: opts.scope ?? (pane ? 'pane' : 'global'), pane, opts };
    this.regs.push(reg);
    this.changed();
    return () => {
      this.regs = this.regs.filter((r) => r !== reg);
      this.changed();
    };
  }

  /** Run the handlers for one key; true when one of them took it. */
  dispatch(e: KeyEventLike, mac = isMacPlatform()): boolean {
    if (MODIFIER_KEYS.has(e.key)) return false;
    const inField = typing(e.target);
    for (const r of this.regs.toReversed()) {
      if (r.opts.enabled === false || (inField && !r.opts.inInputs)) continue;
      if (r.scope === 'pane' && r.pane) {
        if (!r.pane.isFocused()) continue;
        const node = e.target as Node | null;
        if (!isNothingFocused(e.target) && !r.pane.contains(node)) continue;
      }
      if (!r.combos.some((c) => matchCombo(c, e, mac))) continue;
      const before = e.defaultPrevented;
      const out = r.handler(e as unknown as KeyboardEvent);
      const took = out === true || (out === undefined && !before && e.defaultPrevented);
      if (took) {
        if (!e.defaultPrevented) e.preventDefault();
        return true;
      }
    }
    return false;
  }

  /** Document the keys a dispatcher of `source` takes (for the `?` window); returns the undo. */
  document(source: string, entries: readonly ShortcutDoc[]): () => void {
    const doc = { id: ++this.seq, source, entries };
    this.docs.push(doc);
    this.changed();
    return () => {
      this.docs = this.docs.filter((d) => d !== doc);
      this.changed();
    };
  }

  /** What is registered — the `?` window (W2) lists it: labelled keys, then documented ones; each row once. */
  list(): ShortcutEntry[] {
    const out: ShortcutEntry[] = [];
    const seen = new Set<string>();
    const add = (e: ShortcutEntry) => {
      const k = `${e.source ?? ''}\u0000${e.group ?? ''}\u0000${e.label ?? ''}\u0000${e.keys.join(' ')}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push(e);
    };
    for (const r of this.regs) if (r.opts.label) add({ keys: r.combos, label: r.opts.label, group: r.opts.group, scope: r.scope });
    for (const d of this.docs) for (const e of d.entries) add({ keys: [e.keys], label: e.label, group: e.group, scope: 'pane', source: d.source, display: true });
    return out;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private changed() {
    for (const l of this.listeners) l();
  }
}

/** The app's registry. */
export const shortcuts = new ShortcutRegistry();
let installed = false;
function install() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('keydown', (e) => void shortcuts.dispatch(e));
}

/** The keys a module's dispatcher takes, documented for the `?` window while the component is mounted. */
export function useShortcutDocs(source: string, entries: readonly ShortcutDoc[]): void {
  useEffect(() => shortcuts.document(source, entries), [source, entries]);
}

/** The registry's rows, live (the `?` window). */
export function useShortcutList(): ShortcutEntry[] {
  const [, bump] = useState(0);
  useEffect(() => shortcuts.subscribe(() => bump((n) => n + 1)), []);
  return shortcuts.list();
}

/* ------------------------------------------------------------------ the pane a component is drawn in */

export interface PaneInfo extends ShortcutPane {
  /** The pane's active tab. */
  tabId: string;
  /** Whether it is the focused pane now (re-rendered when it changes). */
  focused: boolean;
}

const PaneCtx = createContext<PaneInfo | null>(null);

/** The workspace wraps each pane's content in this. */
export function PaneProvider({ value, children }: { value: PaneInfo; children: ReactNode }) {
  return createElement(PaneCtx.Provider, { value }, children);
}

/** The pane this component is drawn in (null outside the workspace — a module's `background`, a test). */
export function usePane(): PaneInfo | null {
  return useContext(PaneCtx);
}

/**
 * Whether this component's pane is the focused one — e.g. a request from the palette («New task», a picker) is taken by
 * the screen of the focused pane only, though the same screen may be open in two. True outside the workspace.
 */
export function usePaneFocused(): boolean {
  return useContext(PaneCtx)?.focused ?? true;
}

/**
 * A shortcut while the component is mounted (ADR 0018 §7). `keys` — one combo or several (see the file's header); the
 * handler is always the latest one passed (no need to memoize it).
 */
export function useShortcut(keys: string | readonly string[], handler: ShortcutHandler, opts: ShortcutOptions = {}): void {
  const pane = useContext(PaneCtx);
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  const combos = typeof keys === 'string' ? keys : keys.join('\u0000');
  const { scope, label, group, inInputs, enabled } = opts;
  const paneRef = useRef(pane);
  useEffect(() => {
    paneRef.current = pane;
  });
  const paneId = pane?.id;
  useEffect(() => {
    install();
    const p = paneRef.current;
    const live: ShortcutPane | null = p ? { id: p.id, isFocused: () => paneRef.current?.isFocused() ?? false, contains: (n) => paneRef.current?.contains(n) ?? false } : null;
    return shortcuts.register(combos.split('\u0000'), (e) => ref.current(e), { scope, label, group, inInputs, enabled }, live);
  }, [combos, scope, label, group, inInputs, enabled, paneId]);
}
