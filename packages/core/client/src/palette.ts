/**
 * Command palette contract (ADR 0016 §3, UI shell subsystem 15). The shell owns the palette — ⌘K, keyboard, groups,
 * server search, recent items; a module only contributes items through `defineClientModule({ palette })`.
 *
 * Nothing here writes around the command layer: an item that changes data calls `ctx.execute`, which is the same
 * optimistic `POST /v1/commands/{name}` as every screen, and the server re-checks the role. An item that names its
 * `command` is shown only when the caller's role may run it (the allowed list comes from the manifests, `GET /v1/me`).
 */
import { type IconName } from './icons.tsx';
import type { ClientEntity } from './store.ts';

export type PaletteGroup = 'recent' | 'navigation' | 'people' | 'search' | 'workspace' | 'commands' | 'ai';

/** Groups in the order the palette shows them. `people` and `workspace` (panes, layouts, theme — W2) are the shell's. */
export const PALETTE_GROUPS: Record<PaletteGroup, string> = {
  recent: 'Recent',
  navigation: 'Navigation',
  people: 'People',
  search: 'Search',
  workspace: 'Workspace',
  commands: 'Commands',
  ai: 'AI',
};

/** What an item may do when it runs. Bound to the current space, account and query. */
export interface PaletteContext {
  /** The query as typed, trimmed. Items built from it (“New task: …”) read it here. */
  query: string;
  /** Run a command of an enabled module through the command layer (optimistic; the server re-checks the role). */
  execute(command: string, input: unknown): void;
  /** May the caller's role run this command (manifest permissions)? */
  can(command: string): boolean;
  /** Go to a path inside the current space: `/m/tasks`, `/settings/members`. */
  navigate(path: string): void;
  /** Open a module's screen. */
  openModule(module: string): void;
  /** Open an entity in its module: the module's screen, then its `openEntity(id)`. */
  openEntity(id: string, module?: string): void;
  /** Entities of a type from the local store (reads never wait for the network). */
  entities(type: string): ClientEntity[];
}

export interface PaletteItem {
  /** Stable within the contributor: `tasks.new`, `nav.members`. Used for recent items and tests. */
  id: string;
  title: string;
  group: Exclude<PaletteGroup, 'recent' | 'search'>;
  /** Extra words the query may match (synonyms, other languages). */
  keywords?: string[];
  /** Right-aligned secondary text (module, shortcut, email). */
  hint?: string;
  icon?: IconName;
  /** The command this item runs — the palette hides the item when the caller may not run it. */
  command?: string;
  /** Built from the query itself: always shown while the query is not empty, never kept in Recent. */
  fromQuery?: boolean;
  run(ctx: PaletteContext): void | Promise<unknown>;
}

/** A module's contribution: called on every query change with the current context. */
export type PaletteSource = (ctx: PaletteContext) => PaletteItem[];

/** A server search hit (`GET /v1/search`). */
export interface SearchHit {
  id: string;
  type: string;
  module: string;
  title: string;
  snippet: string | null;
  updatedAt: string;
}

/* ------------------------------------------------------------ matching */

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

/** 0 = no match; higher = better. Every query word must occur in the title or keywords; a title prefix ranks first. */
export function matchScore(query: string, item: Pick<PaletteItem, 'title' | 'keywords'>): number {
  const q = norm(query).trim();
  if (!q) return 1;
  const title = norm(item.title);
  const hay = `${title} ${norm((item.keywords ?? []).join(' '))}`;
  const words = q.split(/\s+/);
  if (!words.every((w) => hay.includes(w))) return 0;
  if (title.startsWith(q)) return 4;
  if (title.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(words[0]!))) return 3;
  return title.includes(q) ? 2 : 1;
}

/* ------------------------------------------------------------ recent (per account × space, on this device) */

export type RecentEntry = { kind: 'item'; id: string; title: string; group: PaletteItem['group'] } | { kind: 'entity'; id: string; module: string; type: string; title: string };

export const RECENT_MAX = 5;
const recentKey = (accountId: string, tenantId: string) => `koles.palette:${accountId}:${tenantId}`;

export function loadRecent(accountId: string, tenantId: string): RecentEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(recentKey(accountId, tenantId)) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as RecentEntry[]).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function pushRecent(accountId: string, tenantId: string, e: RecentEntry): RecentEntry[] {
  const next = [e, ...loadRecent(accountId, tenantId).filter((x) => !(x.kind === e.kind && x.id === e.id))].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(recentKey(accountId, tenantId), JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
  return next;
}

/** Sign-out: recent titles are data of that account — they leave the device with its caches. */
export function forgetRecent(accountId: string) {
  try {
    const prefix = `koles.palette:${accountId}:`;
    for (const k of Object.keys(localStorage)) if (k.startsWith(prefix)) localStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}
