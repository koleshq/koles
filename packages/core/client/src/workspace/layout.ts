/**
 * The workspace as a tree (ADR 0018 §7, extends ADR 0017 §3; behaviour of the prototype `workspace/layout.ts`): split
 * nodes hold children and their sizes (percent), pane nodes hold tabs. A tab's content is an **address** — the path inside
 * the space (`/m/tasks/p/WEB/list?q=x`, `/inbox`), see `./location.ts` — never a module's object. Pure functions only:
 * the store (`./store.ts`) applies them, tests run them without a browser.
 */

export interface Tab {
  id: string;
  /** The address inside the space: path + optional `?query`, always starting with `/`. */
  path: string;
}

export interface PaneNode {
  type: 'pane';
  id: string;
  tabs: Tab[];
  activeTabId: string | null;
}

export interface SplitNode {
  type: 'split';
  id: string;
  /** `horizontal` — children side by side (left → right); `vertical` — stacked (top → bottom). */
  direction: 'horizontal' | 'vertical';
  children: LayoutNode[];
  /** Percent per child, summing to ~100. */
  sizes: number[];
}

export type LayoutNode = PaneNode | SplitNode;
/** Where a dragged tab lands on a pane: an edge makes a split, the centre moves it into the pane. */
export type Zone = 'left' | 'right' | 'top' | 'bottom' | 'center';

/** More panes are unreadable on a 13" screen (mod-messenger-ux «Лимиты»); the fifth is refused with a hint. */
export const MAX_PANES = 4;

let counter = 0;
export const uid = (p: string) => `${p}-${Date.now().toString(36)}-${(counter++).toString(36)}`;

export const newTab = (path: string): Tab => ({ id: uid('tab'), path });
export const newPane = (tabs: Tab[] = []): PaneNode => ({ type: 'pane', id: uid('pane'), tabs, activeTabId: tabs[0]?.id ?? null });

export function panes(node: LayoutNode): PaneNode[] {
  return node.type === 'pane' ? [node] : node.children.flatMap(panes);
}
export const countPanes = (node: LayoutNode) => panes(node).length;

export function findPane(node: LayoutNode, id: string | null | undefined): PaneNode | undefined {
  return id ? panes(node).find((p) => p.id === id) : undefined;
}

export function findPaneByTab(node: LayoutNode, tabId: string): PaneNode | undefined {
  return panes(node).find((p) => p.tabs.some((t) => t.id === tabId));
}

export function findTab(node: LayoutNode, tabId: string): Tab | undefined {
  return findPaneByTab(node, tabId)?.tabs.find((t) => t.id === tabId);
}

export const activeTab = (p: PaneNode | undefined): Tab | undefined => p?.tabs.find((t) => t.id === p.activeTabId);

/** Immutable map over panes. */
export function mapPanes(node: LayoutNode, fn: (p: PaneNode) => PaneNode): LayoutNode {
  if (node.type === 'pane') return fn(node);
  return { ...node, children: node.children.map((c) => mapPanes(c, fn)) };
}

export const equalSizes = (n: number) => Array.from({ length: n }, () => 100 / n);

/** Drop empty panes (keeping at least one), collapse single-child splits, flatten same-direction nesting. */
export function normalize(node: LayoutNode, isRoot = true): LayoutNode {
  if (node.type === 'pane') return node;
  let children = node.children.map((c) => normalize(c, false)).filter((c) => !(c.type === 'pane' && c.tabs.length === 0) && !(c.type === 'split' && c.children.length === 0));
  if (children.length === 0) return isRoot ? newPane() : { ...node, children: [] };
  const flat: LayoutNode[] = [];
  for (const c of children) {
    if (c.type === 'split' && c.direction === node.direction) flat.push(...c.children);
    else flat.push(c);
  }
  children = flat;
  if (children.length === 1) return children[0]!;
  const sizes = children.length === node.children.length && node.sizes.length === children.length ? node.sizes : equalSizes(children.length);
  return { ...node, children, sizes };
}

/** Put `pane` next to the pane `targetId` on the given side: a sibling in a split of that direction, else a new split. */
export function splitAt(root: LayoutNode, targetId: string, zone: Exclude<Zone, 'center'>, pane: PaneNode): LayoutNode {
  const direction = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical';
  const before = zone === 'left' || zone === 'top';
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === 'pane') {
      if (node.id !== targetId) return node;
      return { type: 'split', id: uid('split'), direction, children: before ? [pane, node] : [node, pane], sizes: [50, 50] };
    }
    const idx = node.children.findIndex((c) => c.type === 'pane' && c.id === targetId);
    if (idx >= 0 && node.direction === direction) {
      const children = [...node.children];
      children.splice(before ? idx : idx + 1, 0, pane);
      return { ...node, children, sizes: equalSizes(children.length) };
    }
    return { ...node, children: node.children.map(visit) };
  };
  return normalize(visit(root));
}

/** Take a tab out of its pane (the pane's next tab becomes active); the tree is not normalized. */
export function removeTab(root: LayoutNode, tabId: string): { root: LayoutNode; tab?: Tab; paneId?: string; index: number } {
  let removed: Tab | undefined;
  let paneId: string | undefined;
  let index = -1;
  const next = mapPanes(root, (p) => {
    const i = p.tabs.findIndex((t) => t.id === tabId);
    if (i < 0) return p;
    removed = p.tabs[i];
    paneId = p.id;
    index = i;
    const tabs = p.tabs.filter((t) => t.id !== tabId);
    const activeTabId = p.activeTabId === tabId ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null) : p.activeTabId;
    return { ...p, tabs, activeTabId };
  });
  return { root: next, tab: removed, paneId, index };
}

/** Insert a tab into a pane at `index` (the end by default) and make it active. */
export function insertTab(root: LayoutNode, paneId: string, tab: Tab, index?: number): LayoutNode {
  return mapPanes(root, (p) => {
    if (p.id !== paneId) return p;
    const tabs = [...p.tabs];
    tabs.splice(Math.max(0, Math.min(index ?? tabs.length, tabs.length)), 0, tab);
    return { ...p, tabs, activeTabId: tab.id };
  });
}

/** A tab to `index` of its own pane or of another pane; an emptied pane goes. */
export function moveTab(root: LayoutNode, tabId: string, toPaneId: string, index: number): LayoutNode {
  const from = findPaneByTab(root, tabId);
  if (!from || !findPane(root, toPaneId)) return root;
  if (from.id === toPaneId) {
    const tabs = [...from.tabs];
    const i = tabs.findIndex((x) => x.id === tabId);
    const [tab] = tabs.splice(i, 1);
    tabs.splice(Math.max(0, Math.min(index, tabs.length)), 0, tab!);
    return mapPanes(root, (p) => (p.id === from.id ? { ...p, tabs, activeTabId: tabId } : p));
  }
  const { root: without, tab } = removeTab(root, tabId);
  return tab ? normalize(insertTab(without, toPaneId, tab, index)) : root;
}

/** Sizes of one split (after a drag of its divider or a double-click that makes them equal). */
export function setSizes(root: LayoutNode, splitId: string, sizes: number[]): LayoutNode {
  const visit = (n: LayoutNode): LayoutNode => (n.type === 'pane' ? n : n.id === splitId ? { ...n, sizes: [...sizes] } : { ...n, children: n.children.map(visit) });
  return visit(root);
}

export function findSplit(node: LayoutNode, id: string): SplitNode | undefined {
  if (node.type === 'pane') return undefined;
  if (node.id === id) return node;
  for (const c of node.children) {
    const f = findSplit(c, id);
    if (f) return f;
  }
  return undefined;
}

/** The pane before / after `paneId` in reading order (wrapping). */
export function neighbour(root: LayoutNode, paneId: string, dir: 1 | -1): PaneNode {
  const list = panes(root);
  const i = Math.max(0, list.findIndex((p) => p.id === paneId));
  return list[(i + dir + list.length) % list.length]!;
}

/** Structure of a layout without ids and sizes — whether the current one differs from a saved one («modified»). */
export function layoutSignature(n: LayoutNode): string {
  if (n.type === 'pane') return `[${n.tabs.map((t) => t.path).join(',')}]`;
  return `${n.direction[0]}(${n.children.map(layoutSignature).join('|')})`;
}

/** A deep copy with fresh ids: a saved layout can be loaded any number of times. */
export function cloneLayout(n: LayoutNode): LayoutNode {
  if (n.type === 'pane') {
    const tabs = n.tabs.map((t) => ({ id: uid('tab'), path: t.path }));
    const activeIdx = Math.max(0, n.tabs.findIndex((t) => t.id === n.activeTabId));
    return { type: 'pane', id: uid('pane'), tabs, activeTabId: tabs[activeIdx]?.id ?? null };
  }
  return { ...n, id: uid('split'), children: n.children.map(cloneLayout), sizes: [...n.sizes] };
}

/** A tree read from storage that does not hold together → null (the caller starts from one pane). */
export function validLayout(n: unknown, depth = 0): n is LayoutNode {
  if (!n || typeof n !== 'object' || depth > 8) return false;
  const x = n as { type?: unknown; id?: unknown; tabs?: unknown; direction?: unknown; children?: unknown; sizes?: unknown };
  if (typeof x.id !== 'string') return false;
  if (x.type === 'pane')
    return Array.isArray(x.tabs) && (x.tabs as Array<Partial<Tab> | null>).every((t) => !!t && typeof t.id === 'string' && typeof t.path === 'string' && t.path.startsWith('/'));
  if (x.type === 'split')
    return (x.direction === 'horizontal' || x.direction === 'vertical') && Array.isArray(x.children) && x.children.length > 0 && Array.isArray(x.sizes) && (x.children as unknown[]).every((c) => validLayout(c, depth + 1));
  return false;
}

/** One pane with one tab at `path`. */
export const singlePane = (path: string): PaneNode => newPane([newTab(path)]);

/** A layout described by paths — presets (`[['/inbox'], ['/m/tasks']]` = two panes side by side). */
export function layoutOf(columns: string[][], sizes?: number[]): LayoutNode {
  const ps = columns.map((paths) => newPane(paths.map(newTab)));
  if (ps.length === 1) return ps[0]!;
  return { type: 'split', id: uid('split'), direction: 'horizontal', children: ps, sizes: sizes ?? equalSizes(ps.length) };
}
