/**
 * Theme, density and the sidebar switch of the shell (W2, prototype `styles/tokens.css`, `store/store.ts`
 * toggleTheme / toggleDensity / toggleSidebar). Kept **per account × device** in localStorage (`koles:ui:<account>`) and
 * applied to `<html data-theme data-density>` — the colours are CSS variables (`tokens.css`), so a switch repaints
 * without a reload. The last applied choice of the device (`koles:ui:device`) is put on `<html>` before the first render
 * (`applyDevicePrefs`), so the sign-in screen and a reload do not flash the other theme. Other tabs of the same account
 * follow a change (`storage` event).
 *
 * The same context carries the `?` window's open state — the rail, the profile menu, the palette and the key open it.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type Theme = 'light' | 'dark';
export type Density = 'compact' | 'comfortable';

export interface UiPrefs {
  theme: Theme;
  density: Density;
  /** The module sidebars are shown (⌘. hides them). */
  sidebar: boolean;
}

const DEVICE_KEY = 'koles:ui:device';
const accountKey = (accountId: string) => `koles:ui:${accountId}`;

const systemTheme = (): Theme => (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

/** A stored value made safe: anything unknown falls back to the defaults (the OS theme, compact, sidebar on). */
export function parsePrefs(raw: string | null | undefined, fallback?: Partial<UiPrefs>): UiPrefs {
  let v: Partial<UiPrefs> = {};
  try {
    v = raw ? (JSON.parse(raw) as Partial<UiPrefs>) : {};
  } catch {
    v = {};
  }
  const theme = v.theme === 'dark' || v.theme === 'light' ? v.theme : (fallback?.theme ?? systemTheme());
  const density = v.density === 'comfortable' || v.density === 'compact' ? v.density : (fallback?.density ?? 'compact');
  const sidebar = typeof v.sidebar === 'boolean' ? v.sidebar : (fallback?.sidebar ?? true);
  return { theme, density, sidebar };
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: UiPrefs) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode / quota: the choice lives for this page only
  }
}

export function applyPrefs(p: Pick<UiPrefs, 'theme' | 'density'>) {
  const el = document.documentElement;
  if (el.dataset.theme === p.theme && el.dataset.density === p.density) return;
  // one frame without transitions: the whole page repaints at once instead of fading colour by colour
  el.classList.add('theme-switching');
  el.dataset.theme = p.theme;
  el.dataset.density = p.density;
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('theme-switching')));
}

/** Before the first render: the device's last choice (or the OS theme). */
export function applyDevicePrefs() {
  applyPrefs(parsePrefs(read(DEVICE_KEY)));
}

interface UiApi {
  prefs: UiPrefs;
  setTheme: (t: Theme) => void;
  toggleTheme: () => void;
  setDensity: (d: Density) => void;
  toggleDensity: () => void;
  toggleSidebar: () => void;
  /** The `?` window. */
  shortcutsOpen: boolean;
  setShortcutsOpen: (open: boolean) => void;
}

const UiCtx = createContext<UiApi | null>(null);

export function useUi(): UiApi {
  const u = useContext(UiCtx);
  if (!u) throw new Error('UiProvider missing');
  return u;
}

declare global {
  interface Window {
    /** Dev builds only: the shell's theme / density / sidebar (e2e). */
    __kolesUi?: UiApi;
  }
}

/** The account's choice on this device, applied to `<html>`; a first visit of an account starts from the device's. */
export function UiProvider({ accountId, children }: { accountId: string; children: ReactNode }) {
  const [prefs, setPrefs] = useState<UiPrefs>(() => parsePrefs(read(accountKey(accountId)), parsePrefs(read(DEVICE_KEY))));
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    applyPrefs(prefs);
    write(accountKey(accountId), prefs);
    write(DEVICE_KEY, prefs);
  }, [prefs, accountId]);

  // another tab of this account changed it
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === accountKey(accountId) && e.newValue) setPrefs(parsePrefs(e.newValue));
    };
    addEventListener('storage', onStorage);
    return () => removeEventListener('storage', onStorage);
  }, [accountId]);

  const update = useCallback((patch: Partial<UiPrefs>) => setPrefs((p) => ({ ...p, ...patch })), []);
  const api = useMemo<UiApi>(
    () => ({
      prefs,
      setTheme: (theme) => update({ theme }),
      toggleTheme: () => setPrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' })),
      setDensity: (density) => update({ density }),
      toggleDensity: () => setPrefs((p) => ({ ...p, density: p.density === 'compact' ? 'comfortable' : 'compact' })),
      toggleSidebar: () => setPrefs((p) => ({ ...p, sidebar: !p.sidebar })),
      shortcutsOpen,
      setShortcutsOpen,
    }),
    [prefs, update, shortcutsOpen],
  );

  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    window.__kolesUi = api;
    return () => {
      if (window.__kolesUi === api) delete window.__kolesUi;
    };
  }, [api]);

  return <UiCtx.Provider value={api}>{children}</UiCtx.Provider>;
}
