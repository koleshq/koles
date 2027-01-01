import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { type IconName } from './icons.tsx';
import { pageKey, type ClientEntity, type ClientRelation, type PageQuery, type Predictor, type SyncStore } from './store.ts';
import type { AccountMe, DemoInfo, SpaceRef } from './auth.ts';
import type { PaletteSource } from './palette.ts';
import type { ClientSlots, SidebarSection } from './slots.ts';

/** `GET /v1/me` in a space: the account, its spaces and invites, and this space — its members, role, modules. */
export interface Me extends AccountMe {
  tenant: { id: string; name: string; kind: 'personal' | 'team'; slug: string };
  role: SpaceRef['role'];
  /** The space's members; `timeZone` — the IANA zone the person's browser last reported (their profile shows the time). */
  members: Array<{ id: string; name: string; email: string; role: SpaceRef['role']; timeZone?: string | null }>;
  /** Mail domains bound to a team space and how people with an address on them get in (ADR 0012 §4, S1). */
  domains?: Array<{ domain: string; policy: 'off' | 'request' | 'auto' }>;
  /** Whether this server has AI (its operator's key) and transcribes recordings; absent — a server older than the switch. */
  ai?: { enabled: boolean; transcripts: boolean };
  enabled: string[];
  /** Every module of the server — owners and admins only: they switch them on. */
  installed?: Array<{ name: string; title: string }>;
  /** Commands of the enabled modules the caller's role (or one of their groups) may run; the server re-checks every call. */
  commands: Array<{ name: string; module: string; description: string; needsInput: boolean }>;
  /** Groups of the enabled modules (ADR 0018 §6): `<module>.<name>`, the actions it adds, who is in it. */
  groups?: Array<{ name: string; module: string; actions: string[]; members: string[] }>;
  /**
   * Field sensitivity classes (ADR 0014, ADR 0018 §5) — owners and admins only: every entity type of the enabled modules with
   * its declared non-public fields, and this space's overrides (`pending` — the stream and the index are still catching up).
   */
  fields?: {
    types: Array<{ type: string; title: string; declared: Record<string, FieldClass> }>;
    overrides: Array<{ type: string; field: string; class: FieldClass; pending: boolean }>;
  };
  /** A Pro build only: owners and admins of a team space and the server's administrator. */
  license?: LicenseInfo;
  /** A public demo (ADR 0029): what leaves the workspace is switched off, and everything is wiped on a schedule. */
  demo?: DemoInfo;
}

/** The license of a Self-Hosted Pro server (ADR 0025) — never the key itself. */
export interface LicenseInfo {
  /** `community` — no valid key; `grace` — over, still working; `readonly` — Pro data is read, not written. */
  state: 'community' | 'active' | 'grace' | 'readonly';
  /** Why the key at hand is not accepted. */
  problem: 'malformed' | 'signature' | 'expired' | null;
  org: string | null;
  tier: string | null;
  expiresAt: string | null;
  graceUntil: string | null;
  /** People the package is meant for (null — no ceiling) and people there are; going over stops nobody. */
  seats: number | null;
  people: number | null;
  features: Array<{ name: string; built: boolean }>;
  /** Who changes the key: this person, the environment, nobody until KOLES_ADMIN_EMAIL is set, or the server's administrator. */
  manage: 'here' | 'env' | 'unset' | 'admin';
  /** The caller is the server's administrator. */
  admin: boolean;
  revoked?: boolean;
  renewable?: boolean;
}

/** A field's sensitivity class (ADR 0014): `public` · `personal` (cut outside its audience) · `restricted` (never streamed). */
export type FieldClass = 'public' | 'personal' | 'restricted';

/** What a module ships to the browser: its screen and the optimistic predictors for its commands. */
export interface ClientModule {
  name: string;
  title: string;
  icon: IconName;
  View: ComponentType;
  predictors: Record<string, Predictor>;
  /** Items for the command palette (ADR 0016 §3): navigation and command calls; built per query. */
  palette?: PaletteSource;
  /**
   * Open one of this module's entities (a palette search hit, a recent item). The module selects, scrolls to and
   * focuses the object — `createOpenSignal()` covers the usual case — or gives it its own address with
   * `nav.navigate('task/KOL-12')` (ADR 0017 §3). When it does not navigate, the shell opens the module's screen.
   */
  openEntity?: (id: string, nav: OpenEntityNav) => void;
  /**
   * Mounted by the shell for as long as the space is open and the module is enabled — whichever screen is shown (ADR 0017,
   * module-contract). For listeners that must not depend on the module's screen (a reminder that went off). It draws no
   * layout: it tells the person through `useToasts()`; `useModulePath()` inside it navigates within the module.
   */
  background?: ComponentType;
  /**
   * Where the module shows itself on screens it does not own (ADR 0018 §7): items of a message's menu, cards of its objects
   * under a message, links from text to its objects, its bottom tab on a phone (`mobile`, MB1). Drawn only while the module
   * is enabled; a failing slot is isolated.
   */
  slots?: ClientSlots;
  /**
   * The module's sidebar (W2): its sections — Today, Projects, Views… The shell calls it as a hook inside the tab's
   * `ModuleLocationProvider` (so `useModulePath()` tells which row is active) and draws it next to the module's screen,
   * with the sidebar's search, ⌘. and dragging a row into the workspace. A module without it has no sidebar.
   */
  useSidebar?: () => SidebarSection[];
  /**
   * The count on the module's item of the rail (M1: Messages — what is unread in the conversations I am in), live; 0 — no
   * badge. The shell calls it as a hook while the module is enabled.
   */
  useBadge?: () => number;
  /** The title of a tab at one of the module's addresses (`#general` for `c/<id>`); null — the module's title. */
  tabTitle?: (segments: readonly string[], store: SyncStore) => { title: string; icon?: IconName } | null;
}

/** Navigation inside the module for `openEntity`, which runs outside the module's screen (no `useModulePath` there). */
export interface OpenEntityNav {
  navigate(sub: string, opts?: { replace?: boolean }): void;
  href(sub: string): string;
}
export const defineClientModule = (m: ClientModule) => m;

export interface OpenRequest {
  id: string;
  /** Bumps on every request, so opening the same entity again re-runs the module's effect. */
  n: number;
  at: number;
}

/**
 * The usual `openEntity` of a module: a tiny store the shell writes and the module's screen reads. It holds the last
 * request, so it works whether or not the screen is mounted when the shell calls it.
 */
export function createOpenSignal() {
  let current: OpenRequest | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  };
  const get = () => current;
  return {
    open(id: string) {
      current = { id, n: (current?.n ?? 0) + 1, at: Date.now() };
      for (const l of listeners) l();
    },
    /** The last open request, for the module's screen. */
    useOpened(): OpenRequest | null {
      return useSyncExternalStore(subscribe, get);
    },
  };
}

const StoreCtx = createContext<SyncStore | null>(null);
const MeCtx = createContext<Me | null>(null);

export function KolesProvider({ store, me, children }: { store: SyncStore; me: Me; children: ReactNode }) {
  return (
    <StoreCtx.Provider value={store}>
      <MeCtx.Provider value={me}>{children}</MeCtx.Provider>
    </StoreCtx.Provider>
  );
}

export function useStore() {
  const s = useContext(StoreCtx);
  if (!s) throw new Error('KolesProvider missing');
  return s;
}
export function useMe() {
  const m = useContext(MeCtx);
  if (!m) throw new Error('KolesProvider missing');
  return m;
}

function useVersion() {
  const s = useStore();
  return useSyncExternalStore(s.subscribe, s.getVersion);
}

/**
 * Every entity of a type from the local store — reads never wait for the network. Selective: the component
 * re-renders only when an entity of this type changed, and gets the same array until then.
 */
// Caller-declared data shape over the untyped store — the type parameter is the API.
// eslint-disable-next-line typescript/no-unnecessary-type-parameters
export function useEntities<D = Record<string, unknown>>(type: string): Array<ClientEntity & { data: D }> {
  const s = useStore();
  const get = useCallback(() => s.entitiesOf(type), [s, type]);
  return useSyncExternalStore(s.subscribe, get) as Array<ClientEntity & { data: D }>;
}

/** One entity by id; re-renders only when that entity changes (or appears, or leaves). */
// eslint-disable-next-line typescript/no-unnecessary-type-parameters -- same as useEntities
export function useEntity<D = Record<string, unknown>>(id: string | null | undefined) {
  const s = useStore();
  const get = useCallback(() => (id ? s.visible().get(id) : undefined), [s, id]);
  return useSyncExternalStore(s.subscribe, get) as (ClientEntity & { data: D }) | undefined;
}

export function useRun() {
  const s = useStore();
  return useCallback((command: string, input: unknown) => s.run(command, input), [s]);
}

export function useSyncState() {
  const s = useStore();
  useVersion();
  return { conn: s.conn, cursor: s.cursor, pending: s.pending.length, metrics: s.metrics, errors: s.errors, lastRemoteChangeAt: s.lastRemoteChangeAt, isPending: (id: string) => s.isPending(id) };
}

/** What `usePage` gives a screen: the slice newest first, and how to read further back. */
export interface PageView<D> {
  items: Array<ClientEntity & { data: D }>;
  /** A page request is on its way. */
  loading: boolean;
  /** Every page is loaded (the oldest entity of the slice is in `items`). */
  done: boolean;
  /** The last page request failed (offline: the slice shows what the cache holds). */
  error: string | null;
  /** Load the next (older) page; a no-op when `done`. */
  loadMore: () => Promise<void>;
}

/**
 * A slice of entities read in pages (ADR 0018 §1) — the history of a lazy type, a root's children, a thread: the first
 * page loads when the screen mounts, live changes arrive through the stream, `loadMore` reads older pages. The slice
 * reloads by itself when its root is widened; offline it shows what the cache holds (not guaranteed complete).
 */
// eslint-disable-next-line typescript/no-unnecessary-type-parameters -- same as useEntities
export function usePage<D = Record<string, unknown>>(query: PageQuery): PageView<D> {
  const s = useStore();
  const v = useVersion();
  const key = pageKey(query);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is the query's identity
  useEffect(() => s.watchPage(query), [s, key]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const items = useMemo(() => s.pageItems(query) as Array<ClientEntity & { data: D }>, [s, v, key]);
  const st = s.pageState(query);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const loadMore = useCallback(() => s.loadPage(query).then(() => undefined), [s, key]);
  return { items, loading: s.isPageLoading(query), done: !!st?.loaded && st.next === null, error: st?.error ?? null, loadMore };
}

/** Relations of an entity (either end), optionally of one type — those whose both ends the person sees (ADR 0018 §1). */
export function useRelations(entityId: string | null | undefined, type?: string): ClientRelation[] {
  const s = useStore();
  const v = useSyncExternalStore(s.subscribe, s.relationsVersion);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (entityId ? s.relationsOf(entityId, type) : []), [s, v, entityId, type]);
}
