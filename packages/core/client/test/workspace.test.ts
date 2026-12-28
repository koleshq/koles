/**
 * The workspace without a browser (W1, ADR 0018 §7): the tree (split h/v, normalize, ≤ 4 panes), tabs (close / reopen,
 * move, drop on an edge / the centre, n-th / next), full view, named layouts, how a URL opens it (a reload restores, a
 * link from outside opens one pane), the addresses, and the shortcut registry (combos, scope `pane` — only the focused
 * pane, last registered first). The screen itself — `tests/e2e/workspace.spec.ts`.
 */
import { describe, expect, it } from 'vitest';
import { MAX_PANES, countPanes, findPane, layoutOf, layoutSignature, normalize, panes, singlePane, splitAt, newPane, newTab, type LayoutNode, type SplitNode } from '../src/workspace/layout.ts';
import { Workspace, initialState, openMode, type WorkspaceNotice, type WorkspaceSnapshot } from '../src/workspace/store.ts';
import { addressOf, hrefOf, sameAddress, tabLocation } from '../src/workspace/location.ts';
import { ShortcutRegistry, matchCombo, type KeyEventLike, type ShortcutPane } from '../src/workspace/keys.ts';

const paths = (n: LayoutNode) => panes(n).map((p) => p.tabs.map((t) => t.path));

function make(address = '/m/tasks/today') {
  const saved: WorkspaceSnapshot[] = [];
  const notices: WorkspaceNotice[] = [];
  const ws = new Workspace(initialState({ saved: undefined, address, mode: 'single' }), { save: (s) => void saved.push(s) }, { saveDelayMs: 0 });
  ws.setNoticeHandler((n) => notices.push(n));
  return { ws, saved, notices };
}

describe('layout tree', () => {
  it('splits right / down, flattens the same direction, collapses a single child', () => {
    const a = singlePane('/a');
    const b = newPane([newTab('/b')]);
    let root = splitAt(a, a.id, 'right', b);
    expect(root.type).toBe('split');
    expect((root as SplitNode).direction).toBe('horizontal');
    const c = newPane([newTab('/c')]);
    root = splitAt(root, b.id, 'right', c); // same direction → a sibling, not a nested split
    expect((root as SplitNode).children).toHaveLength(3);
    expect((root as SplitNode).sizes.map(Math.round)).toEqual([33, 33, 33]);
    const d = newPane([newTab('/d')]);
    root = splitAt(root, c.id, 'bottom', d); // another direction → a nested split
    expect(layoutSignature(root)).toBe('h([/a]|[/b]|v([/c]|[/d]))');
    // an emptied pane goes, a split of one collapses into it
    const emptied = { ...root, children: (root as SplitNode).children.map((x) => (x.type === 'split' ? { ...x, children: x.children.map((y) => (y.type === 'pane' && y.id === d.id ? { ...y, tabs: [] } : y)) } : x)) } as LayoutNode;
    expect(layoutSignature(normalize(emptied))).toBe('h([/a]|[/b]|[/c])');
  });

  it('left / top put the new pane first', () => {
    const a = singlePane('/a');
    expect(layoutSignature(splitAt(a, a.id, 'left', newPane([newTab('/b')])))).toBe('h([/b]|[/a])');
    expect(layoutSignature(splitAt(a, a.id, 'top', newPane([newTab('/b')])))).toBe('v([/b]|[/a])');
  });
});

describe('Workspace', () => {
  it('⌘\\ splits the focused pane with its address, up to 4 panes; the fifth is refused with a notice', () => {
    const { ws, notices } = make();
    expect(ws.split()).toBe(true);
    expect(paths(ws.getState().root)).toEqual([['/m/tasks/today'], ['/m/tasks/today']]);
    expect(ws.getState().focusedPaneId).toBe(panes(ws.getState().root)[1]!.id); // the new pane is focused
    ws.split();
    ws.split();
    expect(countPanes(ws.getState().root)).toBe(MAX_PANES);
    expect(ws.split()).toBe(false);
    expect(countPanes(ws.getState().root)).toBe(MAX_PANES);
    expect(notices.at(-1)?.kind).toBe('limit');
  });

  it('tabs: open, n-th (9 = last), next / previous, close → reopen where it was; the last tab gives way to the home', () => {
    const { ws, notices } = make('/m/tasks/today');
    const p = ws.focusedPane().id;
    ws.openTab('/inbox');
    ws.openTab('/m/messenger');
    expect(ws.focusedPath()).toBe('/m/messenger');
    ws.activateIndex(1);
    expect(ws.focusedPath()).toBe('/m/tasks/today');
    ws.activateIndex(9);
    expect(ws.focusedPath()).toBe('/m/messenger');
    ws.cycleTab(1); // wraps
    expect(ws.focusedPath()).toBe('/m/tasks/today');
    ws.cycleTab(-1);
    expect(ws.focusedPath()).toBe('/m/messenger');
    ws.activateIndex(2);
    ws.closeTab(); // /inbox
    expect(paths(ws.getState().root)).toEqual([['/m/tasks/today', '/m/messenger']]);
    ws.reopenClosedTab();
    expect(paths(ws.getState().root)).toEqual([['/m/tasks/today', '/inbox', '/m/messenger']]);
    expect(ws.focusedPath()).toBe('/inbox');
    ws.reopenClosedTab();
    expect(notices.at(-1)?.kind).toBe('nothing-to-reopen');
    for (let i = 0; i < 3; i++) ws.closeTab();
    expect(paths(ws.getState().root)).toEqual([['/']]);
    expect(findPane(ws.getState().root, p)).toBeUndefined(); // a fresh pane
  });

  it('a tab dropped on an edge makes a split, on the centre it moves; a sole tab can not split its own pane', () => {
    const { ws } = make('/a');
    ws.openTab('/b');
    const [left] = panes(ws.getState().root);
    const b = left!.tabs[1]!;
    ws.dropTab(b.id, left!.id, 'right');
    expect(paths(ws.getState().root)).toEqual([['/a'], ['/b']]);
    const right = panes(ws.getState().root)[1]!;
    expect(ws.getState().focusedPaneId).toBe(right.id);
    ws.dropTab(b.id, right.id, 'bottom'); // its only tab: nothing
    expect(paths(ws.getState().root)).toEqual([['/a'], ['/b']]);
    ws.dropTab(b.id, panes(ws.getState().root)[0]!.id, 'center'); // back into the first pane — the emptied pane goes
    expect(paths(ws.getState().root)).toEqual([['/a', '/b']]);
    // reorder within a bar
    const only = panes(ws.getState().root)[0]!;
    ws.moveTab(only.tabs[1]!.id, only.id, 0);
    expect(paths(ws.getState().root)).toEqual([['/b', '/a']]);
  });

  it('an address dropped on a pane (a sidebar row, D39): an edge → a split with it, the centre → a tab there; ≤ 4', () => {
    const { ws, notices } = make('/a');
    const first = ws.focusedPane().id;
    ws.openAt('/inbox', first, 'left');
    expect(paths(ws.getState().root)).toEqual([['/inbox'], ['/a']]);
    expect(ws.focusedPath()).toBe('/inbox');
    ws.openAt('/m/messenger', first, 'center');
    expect(paths(ws.getState().root)).toEqual([['/inbox'], ['/a', '/m/messenger']]);
    expect(ws.focusedPath()).toBe('/m/messenger');
    ws.openAt('/x', first, 'bottom');
    ws.openAt('/y', first, 'top');
    expect(countPanes(ws.getState().root)).toBe(4);
    ws.openAt('/z', first, 'right');
    expect(countPanes(ws.getState().root)).toBe(4);
    expect(notices.at(-1)?.kind).toBe('limit');
  });

  it('dropping on an edge at the limit is refused; moving a sole tab to an edge keeps the count', () => {
    const { ws, notices } = make('/a');
    ws.split();
    ws.split();
    ws.split(); // 4 panes, one tab each
    const ps = panes(ws.getState().root);
    ws.dropTab(ps[3]!.tabs[0]!.id, ps[0]!.id, 'bottom'); // moves a whole pane: still 4
    expect(countPanes(ws.getState().root)).toBe(4);
    ws.openTab('/x', panes(ws.getState().root)[0]!.id);
    const first = panes(ws.getState().root)[0]!;
    ws.dropTab(first.tabs.at(-1)!.id, panes(ws.getState().root)[1]!.id, 'right');
    expect(countPanes(ws.getState().root)).toBe(4);
    expect(notices.at(-1)?.kind).toBe('limit');
  });

  it('full view: toggles; a split or ⌘⌥→ leaves it; Back into a hidden pane leaves it too', () => {
    const { ws } = make('/a');
    ws.split();
    const [a, b] = panes(ws.getState().root);
    ws.toggleFullView();
    expect(ws.getState().fullViewPaneId).toBe(b!.id);
    ws.toggleFullView();
    expect(ws.getState().fullViewPaneId).toBeNull();
    ws.toggleFullView(a!.id);
    expect(ws.getState().focusedPaneId).toBe(a!.id);
    ws.focusNeighbour(1);
    expect(ws.getState().fullViewPaneId).toBeNull();
    expect(ws.getState().focusedPaneId).toBe(b!.id);
    ws.toggleFullView();
    ws.split();
    expect(ws.getState().fullViewPaneId).toBeNull();
    ws.toggleFullView();
    ws.applyHistory('/older', a!.tabs[0]!.id);
    expect(ws.getState().fullViewPaneId).toBeNull();
    expect(ws.getState().focusedPaneId).toBe(a!.id);
    expect(ws.focusedPath()).toBe('/older');
  });

  it('the URL moves the focused pane only; another pane keeps its address', () => {
    const { ws } = make('/a');
    ws.split();
    ws.setFocusedPath('/b');
    expect(paths(ws.getState().root)).toEqual([['/a'], ['/b']]);
    ws.focusPane(panes(ws.getState().root)[0]!.id);
    expect(ws.focusedPath()).toBe('/a');
    ws.setTabPath(panes(ws.getState().root)[1]!.tabs[0]!.id, '/c'); // a navigation inside the other pane
    expect(paths(ws.getState().root)).toEqual([['/a'], ['/c']]);
    expect(ws.focusedPath()).toBe('/a');
  });

  it('sizes: set, equalize; the state is saved', async () => {
    const { ws, saved } = make('/a');
    ws.split();
    const split = ws.getState().root as SplitNode;
    ws.setSizes(split.id, [70, 30]);
    expect((ws.getState().root as SplitNode).sizes).toEqual([70, 30]);
    ws.equalize(split.id);
    expect((ws.getState().root as SplitNode).sizes).toEqual([50, 50]);
    await ws.flush();
    expect(saved.at(-1)?.root).toEqual(ws.getState().root);
    expect(saved.at(-1)?.v).toBe(1);
  });

  it('named layouts: save, switch (fresh ids each time), rename, overwrite, delete with undo; the same name overwrites', () => {
    const { ws, notices } = make('/a');
    ws.split();
    ws.setFocusedPath('/b');
    const id = ws.saveLayoutAs('  Pair ')!;
    expect(ws.getState().layouts.map((l) => l.name)).toEqual(['Pair']);
    expect(ws.getState().activeLayoutId).toBe(id);
    ws.closeTab();
    expect(paths(ws.getState().root)).toEqual([['/a']]);
    ws.switchLayout(id);
    expect(paths(ws.getState().root)).toEqual([['/a'], ['/b']]);
    const first = panes(ws.getState().root).map((p) => p.id);
    ws.switchLayout(id);
    expect(panes(ws.getState().root).map((p) => p.id)).not.toEqual(first);
    ws.renameLayout(id, 'Two');
    ws.openTab('/c');
    ws.overwriteLayout(id);
    expect(layoutSignature(ws.getState().layouts[0]!.root)).toBe('h([/a,/c]|[/b])'); // a switch focuses the first pane
    expect(ws.saveLayoutAs('two')).toBe(id); // same name, any case → overwrite
    expect(ws.getState().layouts).toHaveLength(1);
    ws.deleteLayout(id);
    expect(ws.getState().layouts).toHaveLength(0);
    notices.at(-1)!.undo!();
    expect(ws.getState().layouts.map((l) => l.name)).toEqual(['Two']);
  });
});

const saved = (): WorkspaceSnapshot => {
  const a = singlePane('/m/tasks/today');
  const b = singlePane('/inbox');
  const root = splitAt(a, a.id, 'right', b);
  return { v: 1, root, focusedPaneId: b.id, fullViewPaneId: b.id, closedTabs: [], layouts: [{ id: 'l1', name: 'Mine', root: a, savedAt: '' }], activeLayoutId: null };
};


describe('opening for a URL', () => {

  it('a reload, Back, an in-app move or the space root restore; a fresh link elsewhere opens one pane (layouts stay)', () => {
    const s = saved();
    expect(openMode({ saved: s, address: '/m/tasks/p/WEB', freshLoad: true, navigationType: 'reload' })).toBe('restore');
    expect(openMode({ saved: s, address: '/m/tasks/p/WEB', freshLoad: true, navigationType: 'back_forward' })).toBe('restore');
    expect(openMode({ saved: s, address: '/m/tasks/p/WEB', freshLoad: false, navigationType: 'navigate' })).toBe('restore');
    expect(openMode({ saved: s, address: '/', freshLoad: true, navigationType: 'navigate' })).toBe('restore');
    expect(openMode({ saved: s, address: '/inbox', freshLoad: true, navigationType: 'navigate' })).toBe('restore'); // where it already was
    expect(openMode({ saved: s, address: '/m/tasks/p/WEB', freshLoad: true, navigationType: 'navigate' })).toBe('single');
    expect(openMode({ saved: undefined, address: '/x', freshLoad: false })).toBe('single');
    expect(openMode({ saved: { root: { type: 'pane' } }, address: '/x', freshLoad: false })).toBe('single'); // broken → one pane

    const single = initialState({ saved: s, address: '/m/tasks/p/WEB', mode: 'single' });
    expect(paths(single.root)).toEqual([['/m/tasks/p/WEB']]);
    expect(single.layouts.map((l) => l.name)).toEqual(['Mine']);
    const restored = initialState({ saved: s, address: '/m/messenger', mode: 'restore' });
    expect(paths(restored.root)).toEqual([['/m/tasks/today'], ['/m/messenger']]); // the URL wins for the focused pane
    expect(restored.fullViewPaneId).toBe(s.fullViewPaneId); // full view survives a reload
    expect(paths(initialState({ saved: s, address: '/', mode: 'restore' }).root)).toEqual([['/m/tasks/today'], ['/']]); // the root → the space's first screen in the focused pane
  });

  it('a first start gets the presets', () => {
    const st = initialState({ saved: undefined, address: '/', mode: 'single', presets: [{ id: 'p', name: 'Triage', root: layoutOf([['/inbox'], ['/m/tasks']]), savedAt: '' }] });
    expect(st.layouts.map((l) => l.name)).toEqual(['Triage']);
  });
});

describe('addresses', () => {
  it('module or shell, segments decoded, query parsed; the URL of an address and back', () => {
    expect(tabLocation('/m/tasks/t/WEB-12?x=1')).toEqual({ module: 'tasks', segments: ['t', 'WEB-12'], search: { x: '1' } });
    expect(tabLocation('/m/tasks')).toEqual({ module: 'tasks', segments: [], search: {} });
    expect(tabLocation('/dev/discussion/a%20b')).toEqual({ module: null, segments: ['dev', 'discussion', 'a b'], search: {} });
    expect(addressOf('/acme', '/acme/m/tasks/foo', '?x=1')).toBe('/m/tasks/foo?x=1');
    expect(addressOf('/acme', '/acme', '')).toBe('/');
    expect(addressOf('/acme', '/acme/', '')).toBe('/');
    expect(addressOf('/acme', '/acmex/m', '')).toBeNull();
    expect(addressOf('/p/alex', '/login', '')).toBeNull();
    expect(hrefOf('/acme', '/')).toBe('/acme');
    expect(hrefOf('/p/alex', '/m/tasks/today?sort=due')).toBe('/p/alex/m/tasks/today?sort=due');
    expect(sameAddress('/m/tasks/', '/m/tasks')).toBe(true);
    expect(sameAddress('/m/tasks?x=1', '/m/tasks')).toBe(false);
  });
});

const ev = (key: string, o: Partial<KeyEventLike> = {}): KeyEventLike & { prevented: boolean } => {
  const e = {
    key,
    code: o.code ?? (key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key),
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target: null,
    defaultPrevented: false,
    prevented: false,
    preventDefault() {
      e.defaultPrevented = true;
      e.prevented = true;
    },
    ...o,
  };
  return e;
};


const pane = (id: string, focused: { id: string }, inside: Set<unknown>): ShortcutPane => ({ id, isFocused: () => focused.id === id, contains: (n) => inside.has(n) });


describe('shortcut registry', () => {

  it('matches combos exactly: mod is ⌘ on a Mac and Ctrl elsewhere; physical keys by code; ⇧ ignored for a symbol', () => {
    expect(matchCombo('j', ev('j'), true)).toBe(true);
    expect(matchCombo('j', ev('J', { shiftKey: true }), true)).toBe(false);
    expect(matchCombo('shift+j', ev('J', { shiftKey: true }), true)).toBe(true);
    expect(matchCombo('mod+a', ev('a', { metaKey: true }), true)).toBe(true);
    expect(matchCombo('mod+a', ev('a', { ctrlKey: true }), true)).toBe(false);
    expect(matchCombo('mod+a', ev('a', { ctrlKey: true }), false)).toBe(true);
    expect(matchCombo('alt+Digit1', ev('¡', { altKey: true, code: 'Digit1' }), true)).toBe(true);
    expect(matchCombo('mod+Backslash', ev('\\', { metaKey: true, code: 'Backslash' }), true)).toBe(true);
    expect(matchCombo('mod+shift+Enter', ev('Enter', { metaKey: true, shiftKey: true }), true)).toBe(true);
    expect(matchCombo('mod+Enter', ev('Enter', { metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(matchCombo('?', ev('?', { shiftKey: true }), true)).toBe(true);
    expect(matchCombo('Space', ev(' '), true)).toBe(true);
    expect(matchCombo('*', ev('x'), true)).toBe(true);
    expect(matchCombo('*', ev('Shift', { shiftKey: true }), true)).toBe(false);
  });


  it('scope pane: two panes with the same screen — the key acts once, in the focused pane', () => {
    const r = new ShortcutRegistry();
    const focused = { id: 'A' };
    const inA = new Set<unknown>(['rowA']);
    const inB = new Set<unknown>(['rowB']);
    const hits: string[] = [];
    r.register('j', () => void hits.push('A'), {}, pane('A', focused, inA));
    r.register('j', () => void hits.push('B'), {}, pane('B', focused, inB));
    // `void` = not taken, so each hit is visible; a real handler takes the key
    expect(r.dispatch(ev('j', { target: 'rowA' as unknown as EventTarget }), true)).toBe(false);
    expect(hits).toEqual(['A']);
    focused.id = 'B';
    r.dispatch(ev('j', { target: 'rowB' as unknown as EventTarget }), true);
    expect(hits).toEqual(['A', 'B']);
    // the target in A while B is focused (focus moved by the keyboard): neither — A is not focused, B does not hold it
    r.dispatch(ev('j', { target: 'rowA' as unknown as EventTarget }), true);
    expect(hits).toEqual(['A', 'B']);
  });

  it('the last registered goes first; a handler that takes the key ends it and prevents its default; fields are skipped', () => {
    const r = new ShortcutRegistry();
    const hits: string[] = [];
    r.register('*', (e) => {
      hits.push('screen');
      if (e.key === 'j') e.preventDefault();
    });
    const off = r.register('Escape', () => (hits.push('popover'), true), { inInputs: true });
    const esc = ev('Escape');
    expect(r.dispatch(esc, true)).toBe(true);
    expect(esc.prevented).toBe(true);
    expect(hits).toEqual(['popover']);
    off();
    r.dispatch(ev('Escape'), true);
    expect(hits).toEqual(['popover', 'screen']); // not taken by the screen (no preventDefault) — falls through
    expect(r.dispatch(ev('j'), true)).toBe(true);
    const input = { tagName: 'INPUT' } as unknown as EventTarget;
    expect(r.dispatch(ev('j', { target: input }), true)).toBe(false);
    expect(hits).toEqual(['popover', 'screen', 'screen']);
  });

  it('lists labelled shortcuts (the `?` window)', () => {
    const r = new ShortcutRegistry();
    r.register('mod+Backslash', () => true, { label: 'Split', group: 'Tabs & panes' });
    r.register('*', () => false);
    expect(r.list()).toEqual([{ keys: ['mod+Backslash'], label: 'Split', group: 'Tabs & panes', scope: 'global' }]);
  });
});
