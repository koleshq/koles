/**
 * UI shell (core): the space from the URL, the session (cookie) × space store, realtime link, the rail (W2, `rail.tsx`:
 * the space switcher, Inbox first with its badge — ADR 0018 §3 —, the enabled modules, Layouts, `?`, theme, profile menu),
 * the workspace with the modules' sidebars (`workspace.tsx`, `sidebar.tsx`), command palette (⌘K), AI bar, the `?` window,
 * theme and density (`theme.tsx`). It knows modules only as lazy imports of their client entry — loaded
 * when enabled for the space, never otherwise; the `background` of every enabled module stays mounted while the space is open. Switching the space remounts everything under a new store: data,
 * cache and socket are per account × space (ADR 0012 §5–6).
 */
import { Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams } from '@tanstack/react-router';
import {
  ApiError,
  api,
  connect,
  KolesProvider,
  ModuleLocationProvider,
  SlotsProvider,
  LostTexts,
  ToastsProvider,
  UndoToastProvider,
  useUndoToast,
  chunk,
  moduleHref,
  FILE_TYPE,
  listAccounts,
  logout,
  rememberSpace,
  syncTimeZone,
  setActiveAccount,
  signOutAccount,
  spacePath,
  SyncStore,
  useMe,
  useStore,
  useAi,
  useAiEnabled,
  useSyncState,
  useShortcut,
  useIsMobile,
  useWorkspaceState,
  shortcuts,
  hrefOf,
  idsBeginWith,
  WorkspaceDnd,
  type ClientModule,
  type PersonLinks,
  type DeviceAccount,
  type FileData,
  type Me,
  type ModulePath,
  type UndoToastApi,
  type Workspace,
} from '@koles/client';
import { MODULES } from '#registry';
import { DemoBanner, OffInDemo } from './demo.tsx';
import { LicenseBanner } from './license.tsx';
import { CodeStep, rememberNext } from './login.tsx';
import { ApiTokensScreen } from './api-settings.tsx';
import { WebhooksScreen } from './webhook-settings.tsx';
import { NoAccess } from './spaces.tsx';
import { CommandPalette } from './palette.tsx';
import { AiBar, AiHostView } from './ai.tsx';
import { InboxScreen } from './inbox.tsx';
import { MembersScreen } from './members.tsx';
import { SpaceSettingsScreen } from './space-settings.tsx';
import { DevDiscussion } from './dev-discussion.tsx';
import { RouterSync, TopControls, WorkspaceArea, WorkspaceProvider, loadWorkspace, useWorkspace, type ShellScreens } from './workspace.tsx';
import { markRead, meReadAt, readClock } from './me-read.ts';
import { resyncPush } from './push.ts';
import { Rail } from './rail.tsx';
import { ownerModuleOf } from './owner.ts';
import { PersonScreen, personPath } from './person.tsx';
import { ShortcutsDialog } from './shortcuts-dialog.tsx';
import { UiProvider, useUi } from './theme.tsx';
import { MobileShell } from './mobile/app.tsx';
import { MobileSearch } from './mobile/search.tsx';
import { YouScreen } from './mobile/you.tsx';

export interface ShellApi {
  slug: string;
  /** URL prefix of this space: `/acme` or `/p/alex`. */
  base: string;
  /** Every account signed in on this device, with its spaces (the switcher). */
  accounts: DeviceAccount[];
  /** Open a space through the account that owns it there (that account becomes the device default). */
  open: (slug: string, accountId: string) => Promise<void>;
  /** Sign one account out of the device (its caches go); the others stay. */
  signOutOf: (accountId: string) => Promise<void>;
  /** Sign every account out of the device. */
  signOutAll: () => Promise<void>;
}
const ShellCtx = createContext<ShellApi | null>(null);
export function useShell() {
  const s = useContext(ShellCtx);
  if (!s) throw new Error('shell missing');
  return s;
}

async function loadModules(enabled: string[], store: SyncStore) {
  const out: Record<string, ClientModule> = {};
  // the registry's order, not the server's (the rail and the first screen stay put when a module is switched off and on)
  for (const name of Object.keys(MODULES).filter((m) => enabled.includes(m))) {
    const load = MODULES[name];
    if (!load) continue;
    const m = (await load()).default;
    store.registerPredictors(m.predictors);
    out[name] = m;
  }
  return out;
}

/**
 * What opens a space with no network (PWA, D44, ADR 0018 §7 — «reload offline shows the shell»): the last `GET /v1/me`
 * of the space and the device's accounts, kept in the space's own sync cache (IndexedDB, per account × space — it leaves
 * with the cache at sign-out); which cache is the space's is the one pointer kept in localStorage.
 */
const offlineKey = (slug: string) => `koles:offline:${slug}`;

function keepForOffline(slug: string, store: SyncStore, me: Me, device: DeviceAccount[]) {
  try {
    localStorage.setItem(offlineKey(slug), JSON.stringify({ accountId: me.account.id, tenantId: me.tenant.id }));
  } catch {
    return; // storage refused: no offline start for this space
  }
  void store.setLocal('me', me).catch(() => undefined);
  void store.setLocal('accounts', device).catch(() => undefined);
}

function readOfflinePointer(slug: string): { accountId: string; tenantId: string } | null {
  try {
    const p = JSON.parse(localStorage.getItem(offlineKey(slug)) ?? 'null') as { accountId?: unknown; tenantId?: unknown } | null;
    return typeof p?.accountId === 'string' && typeof p.tenantId === 'string' ? { accountId: p.accountId, tenantId: p.tenantId } : null;
  } catch {
    return null;
  }
}

async function openOffline(slug: string): Promise<{ offline: true; me: Me; store: SyncStore; device: DeviceAccount[] } | null> {
  const ptr = readOfflinePointer(slug);
  if (!ptr) return null;
  const store = new SyncStore({ accountId: ptr.accountId, tenantId: ptr.tenantId, space: slug });
  // no cached data — nothing to show (a signed-out account's cache is gone with it)
  if (!(await store.hydrate().catch(() => false))) return (store.close(), null);
  const me = await store.getLocal<Me>('me');
  if (!me) return (store.close(), null);
  return { offline: true, me, store, device: (await store.getLocal<DeviceAccount[]>('accounts')) ?? [] };
}

declare global {
  interface Window {
    __koles?: { store: SyncStore; drop: () => void };
    /** Dev builds only: the module screen's `useModulePath()` (e2e drives and reads it). */
    __kolesModulePath?: ModulePath;
    /** Dev builds only: the shared undo toast, as a module sees it (`useUndoToast()`), and `chunk`. */
    __kolesUndo?: { toast: UndoToastApi | null; chunk: typeof chunk };
  }
}

/** The space slug from the URL: `/acme/…` → `acme`, `/p/alex/…` → `p-alex`. */
function useSpaceSlug() {
  const p = useParams({ strict: false }) as { space?: string; slug?: string };
  return p.slug !== undefined ? `p-${p.slug}` : p.space!;
}

export function SpaceShell() {
  const slug = useSpaceSlug();
  return <SpaceSession key={slug} slug={slug} />;
}

type State =
  | { kind: 'loading' }
  | { kind: 'no-access'; emails: string[] }
  | { kind: 'reauth'; email: string }
  | { kind: 'fatal'; message: string }
  | { kind: 'ready'; store: SyncStore; me: Me; modules: Record<string, ClientModule>; workspace: Workspace };

function SpaceSession({ slug }: { slug: string }) {
  const nav = useNavigate();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [accounts, setAccounts] = useState<DeviceAccount[]>([]);
  const [attempt, setAttempt] = useState(0);
  const sockRef = useRef<ReturnType<typeof connect> | undefined>(undefined);
  const storeRef = useRef<SyncStore | undefined>(undefined);
  const refreshAccounts = useCallback(async () => setAccounts((await listAccounts()).accounts), []);

  useEffect(() => {
    let cancelled = false;
    let offOnline: () => void = () => undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      sockRef.current?.close();
      storeRef.current?.close();
    };
    const fail = async (e: unknown) => {
      if (cancelled) return;
      if (e instanceof ApiError && e.code === 'unauthenticated') {
        stop();
        rememberNext(location.pathname);
        await nav({ to: '/login' });
      } else if (e instanceof ApiError && e.code === 'not_a_member') {
        stop();
        setState({ kind: 'no-access', emails: (e.details as { accounts?: string[] } | undefined)?.accounts ?? [] });
      } else if (e instanceof ApiError && e.code === 'reauth_required') {
        stop();
        setState({ kind: 'reauth', email: (e.details as { email: string }).email });
      } else setState({ kind: 'fatal', message: (e as Error).message });
    };
    (async () => {
      // The server opens the space through whichever signed-in account is its member; this tab then keeps that account.
      // Offline (the network refused, not the server — PWA, D44): the space opens from this device's cache as it was.
      let me: Me;
      let store: SyncStore;
      let cached: boolean;
      let device: DeviceAccount[];
      const firstRead = readClock();
      const online = await api<Me>('GET', '/v1/me', undefined, { space: slug }).catch(async (e: unknown) => {
        if (e instanceof ApiError) throw e;
        const saved = await openOffline(slug);
        if (!saved) throw e;
        return saved;
      });
      if ('offline' in online) {
        ({ me, store, device } = online);
        cached = true;
      } else {
        me = markRead(online, firstRead);
        device = (await listAccounts()).accounts;
        if (device.find((a) => a.active)?.account.id !== me.account.id) void setActiveAccount(me.account.id).catch(() => undefined);
        store = new SyncStore({ accountId: me.account.id, tenantId: me.tenant.id, space: slug });
        cached = await store.hydrate(); // render from IndexedDB (this account × this space) before the network answers
      }
      idsBeginWith(me.demo?.ids);
      storeRef.current = store;
      const modules = await loadModules(me.enabled, store);
      if (!cached) await store.bootstrap();
      // panes, tabs and layouts of this account × space on this device (ADR 0018 §7, D38), opened for the page's URL
      const workspace = await loadWorkspace(store, spacePath(slug), me.enabled);
      if (cancelled) return store.close();
      rememberSpace(me.account.id, slug);
      if (!('offline' in online)) {
        keepForOffline(slug, store, me, device);
        void syncTimeZone(me.account.timeZone, me.account.id).catch(() => undefined); // the browser's zone, if it changed (ADR 0017 §2)
        void resyncPush(me.account.id).catch(() => undefined); // this browser's notifications, if they are on (ADR 0026)
      }
      setAccounts(device);
      setState({ kind: 'ready', store, me, modules, workspace });
      // Resyncs overlap (one per module switch, reconnects): an answer read before the one already shown is not applied
      // over it — a slow resync of an earlier switch would bring back the state before a later one.
      let shownRead = meReadAt(me);
      let refused = false; // the socket stopped for good, until an answer here says that this person may be in the space
      let failures = 0;
      const resync = async () => {
        clearTimeout(retry);
        if (cancelled) return;
        try {
          const at = readClock();
          const me2 = markRead(await store.http<Me>('GET', '/v1/me'), at);
          const modules2 = await loadModules(me2.enabled, store);
          const { reset } = await store.bootstrap();
          if (reset) sockRef.current?.drop(); // another life of the server's data: say hello again from the new cursor
          if (!cancelled && at >= shownRead) {
            shownRead = at;
            setState({ kind: 'ready', store, me: me2, modules: modules2, workspace });
          }
          if (!cancelled) setAccounts((await listAccounts()).accounts);
          failures = 0;
          if (refused) sockRef.current?.again();
          refused = false;
        } catch (e) {
          // The network (offline again), or a server that cannot answer now (its database is away): the shell stays on what
          // it has. The socket retries the first; what nobody else retries is asked again here.
          const failing = e instanceof ApiError && (e.status >= 500 || e.status === 429);
          if (e instanceof ApiError && !failing) await fail(e);
          else if ((failing || refused) && !cancelled) retry = setTimeout(() => void resync(), Math.min(30_000, 1000 * 2 ** failures++) * (0.5 + Math.random() / 2));
        }
      };
      // opened offline: once the network is back, the account, the modules and the data are read again
      if ('offline' in online) {
        const back = () => void resync();
        addEventListener('online', back, { once: true });
        offOnline = () => removeEventListener('online', back);
      }
      const onRefused = () => {
        refused = true;
        void resync();
      };
      sockRef.current = connect(store, { onResync: () => void resync(), onRefused });
      window.__koles = { store, drop: () => sockRef.current?.drop() };
      return undefined;
    })().catch(fail);
    return () => {
      cancelled = true;
      clearTimeout(retry);
      offOnline();
      stop();
    };
  }, [slug, nav, attempt]);

  const current = state.kind === 'ready' ? state.me.account.id : undefined;
  const shell = useMemo<ShellApi>(
    () => ({
      slug,
      base: spacePath(slug),
      accounts,
      open: async (to, accountId) => {
        if (!accounts.find((a) => a.account.id === accountId)?.active) await setActiveAccount(accountId);
        await nav({ href: spacePath(to) });
      },
      signOutOf: async (accountId) => {
        if (accountId === current) {
          sockRef.current?.close();
          storeRef.current?.close();
        }
        await signOutAccount(accountId);
        if (accountId === current) await nav({ to: '/' });
        else await refreshAccounts();
      },
      signOutAll: async () => {
        sockRef.current?.close();
        storeRef.current?.close();
        await logout(current ? { accountId: current } : undefined);
        await nav({ to: '/login' });
      },
    }),
    [slug, accounts, current, nav, refreshAccounts],
  );

  if (state.kind === 'no-access') return <NoAccess emails={state.emails} />;
  if (state.kind === 'reauth') {
    return (
      <CodeStep
        email={state.email}
        autoSend
        title="Confirm it’s you"
        note={<>It has been more than 7 days since this account last signed in to a team space. </>}
        onSignedIn={() => {
          setState({ kind: 'loading' });
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
  if (state.kind === 'fatal') return <div className="p-8 text-red-600">Failed to start: {state.message}</div>;
  if (state.kind === 'loading') return <div className="p-8 text-sm text-zinc-400">Loading…</div>;
  return <ReadyShell state={state} shell={shell} slug={slug} accounts={accounts} />;
}

// a public demo has neither (ADR 0029): an address typed by hand says so
const TokensScreen = () => (
  <OffInDemo>
    <ApiTokensScreen />
  </OffInDemo>
);
const HooksScreen = () => (
  <OffInDemo>
    <WebhooksScreen />
  </OffInDemo>
);

/** The screens of the shell a tab can show (by their path in the space); modules come through `/m/<module>/…`. */
function shellScreens(): ShellScreens {
  // `search` and `you` are the phone's tabs (MB1); on the desktop they open in a pane like any screen
  return { inbox: InboxScreen, search: MobileSearch, you: YouScreen, settings: SpaceSettingsScreen, 'settings/members': MembersScreen, 'settings/tokens': TokensScreen, 'settings/webhooks': HooksScreen, 'people/:id': PersonScreen, dev: DevScreen, ...(import.meta.env.DEV ? { 'dev/discussion': DevDiscussion } : {}) };
}

function ReadyShell({ state, shell, slug, accounts }: { state: Extract<State, { kind: 'ready' }>; shell: ShellApi; slug: string; accounts: DeviceAccount[] }) {
  const screens = useMemo(() => shellScreens(), []);
  // narrower than 768 px: the phone's shell (MB1, ADR 0018 §7), switched live both ways — what is above it stays mounted
  const mobile = useIsMobile();
  return (
    <ShellCtx.Provider value={shell}>
      <UiProvider accountId={state.me.account.id}>
        <WorkspaceProvider value={state.workspace}>
          <KolesProvider store={state.store} me={state.me}>
            <UndoToastProvider>
              {import.meta.env.DEV && <UndoToastProbe />}
              <ToastsProvider>
                <ModuleBackgrounds modules={state.modules} base={shell.base} />
                <ShellSlots modules={state.modules} base={shell.base}>
                  <AiHostView>
                    <ShellKeys />
                    <ShellPalette modules={state.modules} base={shell.base} slug={slug} accounts={accounts} openSpace={shell.open} />
                    <ShortcutsDialog modules={state.modules} />
                    {mobile ? (
                      <>
                        <MobileShell base={shell.base} modules={state.modules} ws={state.workspace} screens={screens} />
                        <Toasts />
                        <LostTexts />
                      </>
                    ) : (
                      <DesktopShell shell={shell} state={state} screens={screens} />
                    )}
                  </AiHostView>
                </ShellSlots>
              </ToastsProvider>
            </UndoToastProvider>
          </KolesProvider>
        </WorkspaceProvider>
      </UiProvider>
    </ShellCtx.Provider>
  );
}

/** The desktop: the rail, the AI bar, the workspace's panes (the URL is the focused pane's address). */
function DesktopShell({ shell, state, screens }: { shell: ShellApi; state: Extract<State, { kind: 'ready' }>; screens: ShellScreens }) {
  return (
    <>
      <RouterSync ws={state.workspace} base={shell.base} />
      <WorkspaceDnd workspace={state.workspace}>
        <div className="flex h-screen bg-bg text-fg">
          <ShellRail shell={shell} modules={state.modules} />
          <div className="flex min-w-0 flex-1 flex-col">
            <DemoBanner />
            <LicenseBanner />
            <div className="flex items-stretch">
              <div className="min-w-0 flex-1">
                <AiBar />
              </div>
              <div className="flex items-center border-b border-zinc-200 bg-white pr-2 empty:hidden">
                <TopControls modules={state.modules} />
              </div>
            </div>
            <main className="flex min-h-0 flex-1 overflow-hidden">
              <WorkspaceArea ws={state.workspace} base={shell.base} modules={state.modules} screens={screens} />
            </main>
          </div>
          <Toasts />
          <LostTexts />
        </div>
      </WorkspaceDnd>
    </>
  );
}

/** Full view (ADR 0018 §7): the pane fills the window — the rail goes too, the layout is kept. */
function ShellRail({ shell, modules }: { shell: ShellApi; modules: Record<string, ClientModule> }) {
  const ws = useWorkspaceState(useWorkspace());
  return ws.fullViewPaneId ? null : <Rail shell={shell} modules={modules} />;
}

const SPACE_KEYS = Array.from({ length: 9 }, (_, i) => `mod+alt+Digit${i + 1}`);

/**
 * The shell's keys, in the registry (ADR 0018 §7) so the `?` window lists them: ⌥⌘1…9 (Ctrl+Alt+1…9 elsewhere) — switch
 * space, ignored while typing (grill M3); `?` — the shortcuts window; ⌘. — hide / show the sidebars.
 */
function ShellKeys() {
  const { accounts, open } = useShell();
  const ui = useUi();
  const flat = useMemo(() => accounts.flatMap((a) => a.spaces.map((s) => ({ slug: s.slug, accountId: a.account.id }))), [accounts]);
  const nav = { scope: 'global' as const, group: 'Navigation' };
  useShortcut(
    SPACE_KEYS,
    (e) => {
      const s = flat[Number(e.code.replace('Digit', '')) - 1];
      if (!s) return false;
      void open(s.slug, s.accountId);
      return true;
    },
    { ...nav, label: 'Switch to space 1…9 (in the order of the switcher)' },
  );
  useShortcut('?', () => (ui.setShortcutsOpen(!ui.shortcutsOpen), true), { ...nav, label: 'Keyboard shortcuts (this window)' });
  useShortcut('mod+Period', () => (ui.toggleSidebar(), true), { ...nav, inInputs: true, label: 'Hide / show the sidebar' });
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    window.__kolesShortcuts = shortcuts;
    return () => void delete window.__kolesShortcuts;
  }, []);
  return null;
}

/**
 * The client slots of the enabled modules (ADR 0018 §7) for every screen of the space: only `modules` (the enabled ones)
 * are passed, so a disabled module's slots are never drawn. An object link opens where its module shows it — the same
 * route as the palette's `openEntity`; its address is the module's screen.
 */
function ShellSlots({ modules, base, children }: { modules: Record<string, ClientModule>; base: string; children: ReactNode }) {
  const store = useStore();
  const nav = useNavigate();
  const list = useMemo(() => Object.values(modules), [modules]);
  const ownerOf = useCallback(
    (id: string) => {
      const e = store.visible().get(id);
      const file = e?.type === FILE_TYPE ? (e.data as unknown as FileData) : null;
      const m = file ? file.parentModule : ownerModuleOf(e);
      return m && modules[m] ? { module: m, target: file ? file.parentId : id } : null;
    },
    [store, modules],
  );
  const href = useCallback(
    (id: string) => {
      const o = ownerOf(id);
      return o ? `${base}/m/${o.module}` : undefined;
    },
    [ownerOf, base],
  );
  const openIn = useCallback(
    (module: string, target: string) => {
      const root = `${base}/m/${module}`;
      let moved = false;
      modules[module]!.openEntity?.(target, {
        navigate: (sub, opts) => {
          moved = true;
          void nav({ href: moduleHref(root, sub), replace: opts?.replace });
        },
        href: (sub) => moduleHref(root, sub),
      });
      if (!moved && location.pathname !== root && !location.pathname.startsWith(`${root}/`)) void nav({ href: root });
    },
    [modules, base, nav],
  );
  const open = useCallback(
    (id: string) => {
      const o = ownerOf(id);
      if (!o) {
        // not in the store (a message of a page not read yet): read it by id to learn its module, then open it (M1)
        if (!store.visible().get(id)) {
          void store
            .http<{ entity: { module: string; data: Record<string, unknown> } }>('GET', `/v1/entities/${id}`)
            .then((x) => {
              const m = ownerModuleOf(x.entity);
              if (m && modules[m]) openIn(m, id);
            })
            .catch(() => undefined);
        }
        return;
      }
      openIn(o.module, o.target);
    },
    [ownerOf, store, modules, openIn],
  );
  const me = useMe();
  // a person's profile — an @-mention in a message links to it (only a member of the space has one)
  const person = useMemo<PersonLinks>(
    () => ({
      href: (id) => (me.members.some((m) => m.id === id) ? hrefOf(base, personPath(id)) : undefined),
      open: (id) => void nav({ href: hrefOf(base, personPath(id)) }),
    }),
    [me.members, base, nav],
  );
  return (
    <SlotsProvider modules={list} open={open} href={href} person={person}>
      {children}
    </SlotsProvider>
  );
}

/** The palette's “Ask AI: …” goes the same route as the AI bar: a plan on the confirmation screen. */
function ShellPalette(props: Omit<Parameters<typeof CommandPalette>[0], 'askAi'>) {
  const ai = useAi();
  return <CommandPalette {...props} askAi={ai ? (text) => ai.plan(text) : undefined} />;
}

function Toasts() {
  const s = useSyncState();
  const last = s.errors.at(-1);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!last || now - last.at > 5000) return null;
  return (
    <div className="fixed right-4 bottom-4 rounded-md bg-red-600 px-3 py-2 text-sm text-white shadow" data-testid="toast">
      {last.kept ?? `${last.command}: ${last.message} — change rolled back`}
    </div>
  );
}

/**
 * The `background` of every enabled module (module-contract, ADR 0017): mounted while the space is open, whichever screen
 * is shown, with the module's own `useModulePath()`; a background that throws is switched off, not the shell.
 */
function ModuleBackgrounds({ modules, base }: { modules: Record<string, ClientModule>; base: string }) {
  const loc = useLocation();
  const nav = useNavigate();
  const go = useCallback((href: string, opts?: { replace?: boolean }) => void nav({ href, replace: opts?.replace }), [nav]);
  return (
    <>
      {Object.values(modules).map((m) =>
        m.background ? (
          <ModuleLocationProvider key={m.name} value={{ base: `${base}/m/${m.name}`, pathname: loc.pathname, searchStr: loc.searchStr, go }}>
            <BackgroundBoundary name={m.name}>
              <m.background />
            </BackgroundBoundary>
          </ModuleLocationProvider>
        ) : null,
      )}
    </>
  );
}

class BackgroundBoundary extends Component<{ name: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(e: Error, info: ErrorInfo) {
    console.error(`the background of module “${this.props.name}” failed and is off until reload`, e, info.componentStack);
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Dev builds only: the undo toast a module gets from `useUndoToast()`, for e2e. */
function UndoToastProbe() {
  const toast = useUndoToast();
  useEffect(() => {
    window.__kolesUndo = { toast, chunk };
  }, [toast]);
  return null;
}

export function DevScreen() {
  const store = useStore();
  const ai = useAiEnabled();
  const s = useSyncState();
  const [spec, setSpec] = useState<{ paths: Record<string, unknown> } | null>(null);
  const [tools, setTools] = useState<{ provider: string | null; tools: Array<{ name: string; description: string }> } | null>(null);
  useEffect(() => {
    void store.http<typeof spec>('GET', '/v1/openapi.json').then(setSpec);
    if (ai) void store.http<typeof tools>('GET', '/v1/ai/tools').then(setTools);
  }, [store, ai]);
  const pct = useMemo(() => {
    const xs = s.metrics.serverSamples.toSorted((a, b) => a - b);
    const q = (p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!.toFixed(1) : '—');
    return { n: xs.length, p50: q(0.5), p95: q(0.95) };
  }, [s.metrics.serverSamples]);
  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6 text-sm">
      <section>
        <h2 className="mb-2 font-semibold">Sync</h2>
        <div className="grid grid-cols-4 gap-2">
          <Stat label="connection" value={s.conn} />
          <Stat label="cursor" value={String(s.cursor)} />
          <Stat label="server command p50 / p95" value={`${pct.p50} / ${pct.p95} ms (n=${pct.n})`} />
          <Stat label="last optimistic UI" value={`${s.metrics.lastOptimisticMs?.toFixed(1) ?? '—'} ms`} />
        </div>
        <button data-testid="drop-socket" onClick={() => window.__koles?.drop()} className="mt-2 rounded border border-zinc-300 px-2 py-1">
          Drop connection (network blip)
        </button>
      </section>
      <section>
        <h2 className="mb-2 font-semibold">OpenAPI — generated from manifests ({spec ? Object.keys(spec.paths).length : '…'} operations)</h2>
        <ul className="grid grid-cols-2 gap-x-4 font-mono text-xs" data-testid="openapi-paths">
          {spec && Object.keys(spec.paths).map((p) => <li key={p}>POST {p}</li>)}
        </ul>
      </section>
      {ai && (
        <section>
          <h2 className="mb-2 font-semibold">AI tools — generated from manifests (provider: {tools ? (tools.provider ?? 'off') : '…'})</h2>
          <ul className="space-y-1 text-xs" data-testid="ai-tools">
            {tools?.tools.map((t) => (
              <li key={t.name}>
                <span className="font-mono">{t.name}</span> — {t.description}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-zinc-200 bg-white p-2">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="font-medium">{value}</div>
    </div>
  );
}
