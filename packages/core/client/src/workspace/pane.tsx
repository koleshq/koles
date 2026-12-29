/**
 * The workspace on screen (ADR 0018 §7; prototype `workspace/Workspace.tsx`, `Pane.tsx`): the tree of panes drawn with
 * react-resizable-panels (drag a divider, double-click it — equal sizes), each pane — its tab bar and the active tab's
 * content, which the shell draws (`renderTab`: a module's screen with its own `useModulePath()`, a screen of the shell).
 * Full view draws one pane on the whole workspace, the tree is kept. Dragging a tab (dnd-kit): along a bar — order, onto
 * another bar — move, onto a pane's edge — a new split, its centre — move there (five drop zones).
 *
 * The workspace's keys are registered here (`useShortcut`, scope global): ⌘\ split, ⌘⇧↵ full view, ⌥W / ⌘W close,
 * ⌥⇧T / ⌘⇧T reopen, ⌥1…9 / ⌘1…9 tab n (9 = last), ⌥] ⌥[ / ⌃Tab ⌃⇧Tab / ⌘⇧] ⌘⇧[ next / previous, ⌘⌥← / → pane.
 * In a browser tab ⌘W, ⌘1…9 and ⌃Tab belong to the browser — the ⌥ variants are for it (mod-messenger-ux).
 */
import { Fragment, memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { DndContext, DragOverlay, PointerSensor, pointerWithin, useDndContext, useDraggable, useDroppable, useSensor, useSensors, type CollisionDetection, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { Panel, PanelGroup, PanelResizeHandle, type ImperativePanelGroupHandle } from 'react-resizable-panels';
import { Icon } from '../icons.tsx';
import { activeTab, countPanes, findPane, panes, type LayoutNode, type PaneNode, type SplitNode, type Tab, type Zone } from './layout.ts';
import { PaneProvider, useShortcut, type PaneInfo } from './keys.ts';
import { useWorkspaceState, type Workspace, type WorkspaceState } from './store.ts';
import { TabBar, kbd, type TabDrag, type TabTitle } from './tabs.tsx';

export interface WorkspaceViewProps {
  workspace: Workspace;
  /** What the active tab of a pane shows. Called with the pane's info (focused or not). */
  renderTab: (tab: Tab, pane: PaneInfo) => ReactNode;
  /** A tab's title from its address. */
  titleOf: (path: string) => TabTitle;
  /** The address of a new tab (＋). */
  newTabPath: () => string;
}

/** A place of the shell dragged into the workspace (D39): a sidebar row — its address opens where it is dropped. */
export interface AddressDrag {
  type: 'address';
  path: string;
  label: string;
  /** A module's sidebar row (M1): which, so a drop on another row of that sidebar can rearrange it. */
  row?: { module: string; id: string };
}

/** A place in the shell that takes a dragged row (a module's sidebar row or section, M1) — `useRowDrop`. */
interface RowDrop {
  type: 'drop';
  onDrop: (a: AddressDrag) => void;
}
type Drag = TabDrag | AddressDrag;

/**
 * The drag and drop of the workspace (D39). It wraps the whole shell, not only the panes: a tab and a row of the shell
 * (`useAddressDrag`) are dragged in one context — onto a tab bar, onto a pane's edge (a split) or its centre (a tab there).
 * A module's own drag (the tasks board) is a context of its own inside a pane and does not reach here.
 */
export function WorkspaceDnd({ workspace: ws, children }: { workspace: Workspace; children: ReactNode }) {
  const [dragging, setDragging] = useState<Drag | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const onDragStart = (e: DragStartEvent) => setDragging((e.active.data.current as Drag | undefined) ?? null);
  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null);
    const a = e.active.data.current as Drag | undefined;
    const o = e.over?.data.current as ({ type: 'zone'; paneId: string; zone: Zone } | { type: 'tabbar'; paneId: string } | TabDrag | RowDrop) | undefined;
    if (!a || !o) return;
    if (o.type === 'drop') return void (a.type === 'address' && o.onDrop(a));
    const at = o.type === 'tab' ? (findPane(ws.getState().root, o.paneId)?.tabs.findIndex((t) => t.id === o.tabId) ?? -1) : -1;
    if (a.type === 'address') {
      if (o.type === 'zone') return ws.openAt(a.path, o.paneId, o.zone);
      return void ws.openTab(a.path, o.paneId, at >= 0 ? at : undefined);
    }
    if (o.type === 'zone') return ws.dropTab(a.tabId, o.paneId, o.zone);
    if (o.type === 'tabbar') return ws.moveTab(a.tabId, o.paneId, Number.MAX_SAFE_INTEGER);
    if (o.tabId !== a.tabId && at >= 0) ws.moveTab(a.tabId, o.paneId, at);
  };
  return (
    <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      {children}
      <DragOverlay dropAnimation={null}>
        {dragging && (
          <div className="flex h-8 max-w-[220px] items-center rounded-md border border-copper-200 bg-white px-2.5 text-[12.5px] shadow-lg" data-testid="tab-drag-overlay">
            <span className="truncate">{dragging.label}</span>
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}

/** Make a row of the shell draggable into the workspace (spread `listeners` / `attributes`, set `setNodeRef`). */
export function useAddressDrag(path: string, label: string, row?: AddressDrag['row']) {
  const id = useId();
  const data: AddressDrag = { type: 'address', path, label, ...(row ? { row } : {}) };
  return useDraggable({ id: `address:${id}`, data });
}

/**
 * A place of the shell a row may be dropped on (M1: a module's sidebar row or section heading — the module rearranges its
 * sidebar). `onDrop` gets the dragged row; `disabled` — takes nothing. Returns what `useDroppable` does.
 */
export function useRowDrop(onDrop: (a: AddressDrag) => void, disabled = false) {
  const id = useId();
  const data: RowDrop = { type: 'drop', onDrop };
  return useDroppable({ id: `drop:${id}`, data, disabled });
}

/** The panes. Inside `WorkspaceDnd`. */
export function WorkspaceView({ workspace: ws, renderTab, titleOf, newTabPath }: WorkspaceViewProps) {
  const state = useWorkspaceState(ws);
  const full = state.fullViewPaneId ? findPane(state.root, state.fullViewPaneId) : undefined;
  useWorkspaceKeys(ws);
  return (
    <div className="h-full min-h-0 min-w-0 flex-1" data-testid="workspace" data-panes={countPanes(state.root)} data-full-view={full ? full.id : undefined}>
      {full ? <PaneView ws={ws} pane={full} renderTab={renderTab} titleOf={titleOf} newTabPath={newTabPath} /> : <NodeView ws={ws} node={state.root} renderTab={renderTab} titleOf={titleOf} newTabPath={newTabPath} />}
    </div>
  );
}

/** A tab under the pointer wins over its bar, the bar over a drop zone. */
const rank = (id: string | number) => (String(id).startsWith('tab:') ? 0 : String(id).startsWith('tabbar:') ? 1 : 2);
const collision: CollisionDetection = (args) => pointerWithin(args).toSorted((a, b) => rank(a.id) - rank(b.id));

type ViewProps = Omit<WorkspaceViewProps, 'workspace'> & { ws: Workspace };

function NodeView({ node, ...rest }: ViewProps & { node: LayoutNode }) {
  return node.type === 'pane' ? <PaneView pane={node} {...rest} /> : <SplitView node={node} {...rest} />;
}

function SplitView({ node, ws, ...rest }: ViewProps & { node: SplitNode }) {
  const group = useRef<ImperativePanelGroupHandle>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // a change of structure (a pane added / removed) draws the group anew with the stored sizes
  const structure = node.children.map((c) => c.id).join('|');
  // sizes changed from outside (equalize, a layout switched): tell the group
  const sizesKey = node.sizes.map((s) => s.toFixed(1)).join(',');
  useEffect(() => {
    const cur = group.current?.getLayout();
    if (cur && cur.length === node.sizes.length && cur.some((s, i) => Math.abs(s - node.sizes[i]!) > 0.5)) group.current?.setLayout(node.sizes);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by value
  }, [sizesKey]);
  return (
    <PanelGroup
      key={structure}
      ref={group}
      direction={node.direction}
      onLayout={(sizes) => {
        clearTimeout(timer.current);
        timer.current = setTimeout(() => ws.setSizes(node.id, sizes), 250);
      }}
      data-testid="pane-group"
      data-direction={node.direction}
    >
      {node.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && (
            <PanelResizeHandle
              // 5 px to grab (and to double-click), drawn as a 1 px line
              className="group/divider relative z-10 -mx-[2px] w-[5px] shrink-0 data-[panel-group-direction=vertical]:-my-[2px] data-[panel-group-direction=vertical]:mx-0 data-[panel-group-direction=vertical]:h-[5px] data-[panel-group-direction=vertical]:w-auto"
              onDoubleClick={() => {
                const n = node.children.length;
                group.current?.setLayout(Array.from({ length: n }, () => 100 / n));
                ws.equalize(node.id);
              }}
              title="Drag to resize · double-click to make equal"
              data-testid="pane-divider"
            >
              <span className="pointer-events-none absolute inset-y-0 left-[2px] w-px bg-zinc-200 group-hover/divider:bg-copper-400 group-data-[resize-handle-state=drag]/divider:bg-copper-500 group-data-[panel-group-direction=vertical]/divider:inset-x-0 group-data-[panel-group-direction=vertical]/divider:top-[2px] group-data-[panel-group-direction=vertical]/divider:left-0 group-data-[panel-group-direction=vertical]/divider:h-px group-data-[panel-group-direction=vertical]/divider:w-auto" />
            </PanelResizeHandle>
          )}
          <Panel id={child.id} order={i} defaultSize={node.sizes[i] ?? 100 / node.children.length} minSize={12}>
            <NodeView node={child} ws={ws} {...rest} />
          </Panel>
        </Fragment>
      ))}
    </PanelGroup>
  );
}

function PaneView({ ws, pane, renderTab, titleOf, newTabPath }: ViewProps & { pane: PaneNode }) {
  const state = useWorkspaceState(ws);
  const focused = state.focusedPaneId === pane.id;
  const multi = state.root.type === 'split';
  const el = useRef<HTMLElement>(null);
  const tab = activeTab(pane);
  const tabId = tab?.id ?? 'none';
  // the registry reads “focused” live (a key right after a click), the render reads it from the state
  const paneId = pane.id;
  const isFocused = useCallback(() => ws.getState().focusedPaneId === paneId, [ws, paneId]);
  const contains = useCallback((n: Node | null) => !!n && !!el.current?.contains(n), []);
  const info = useMemo<PaneInfo>(() => ({ id: paneId, tabId, focused, isFocused, contains }), [paneId, tabId, focused, isFocused, contains]);
  // the keyboard moved the focus here (⌘⌥←/→) while the DOM focus is still in another pane: follow it
  useEffect(() => {
    if (!focused) return;
    const a = document.activeElement;
    if (a && a !== document.body && !el.current?.contains(a) && a.closest('[data-pane-id]')) el.current?.focus({ preventScroll: true });
  }, [focused]);

  return (
    <PaneProvider value={info}>
      <section
        ref={el}
        tabIndex={-1}
        className="flex h-full min-h-0 min-w-0 flex-col bg-white outline-none"
        onPointerDownCapture={() => ws.focusPane(pane.id)}
        onFocusCapture={() => ws.focusPane(pane.id)}
        data-testid="pane"
        data-pane-id={pane.id}
        data-focused={focused ? 'true' : 'false'}
      >
        {showsTabBar(state, pane) && <TabBar ws={ws} pane={pane} focused={focused} multi={multi} fullView={state.fullViewPaneId === pane.id} hiddenPanes={panes(state.root).length - 1} titleOf={titleOf} newTabPath={newTabPath} />}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-auto" data-testid="pane-content">
            {tab ? <TabHost key={tab.id} tab={tab} pane={info} renderTab={renderTab} /> : <div className="p-8 text-sm text-zinc-400">Nothing open in this pane.</div>}
          </div>
          <DropZones paneId={pane.id} />
        </div>
      </section>
    </PaneProvider>
  );
}

/**
 * One pane with one tab draws no tab bar: the screen keeps the whole height it had before panes (the existing screens
 * at 1024 × 768 are laid out for it); its buttons are `WorkspaceControls` in the shell's top row. A second tab, a second
 * pane or full view bring the bar.
 */
export function showsTabBar(state: WorkspaceState, pane: PaneNode): boolean {
  return state.root.type === 'split' || pane.tabs.length > 1 || state.fullViewPaneId === pane.id;
}

/** New tab, split, full view — for the single pane without a tab bar (the shell puts them in its top row). */
export function WorkspaceControls({ workspace: ws, newTabPath }: { workspace: Workspace; newTabPath: () => string }) {
  const state = useWorkspaceState(ws);
  const pane = findPane(state.root, state.focusedPaneId) ?? panes(state.root)[0]!;
  if (showsTabBar(state, pane)) return null;
  return (
    <div className="flex items-center gap-0.5" data-testid="workspace-controls">
      <ControlButton title="New tab" onClick={() => ws.openTab(newTabPath(), pane.id)} testId="workspace-new-tab">
        <Icon name="plus" size={16} />
      </ControlButton>
      <ControlButton title={`Split right (${kbd.split()})`} onClick={() => ws.split(pane.id)} testId="workspace-split">
        <Icon name="split" size={16} />
      </ControlButton>
      <ControlButton title={`Full view (${kbd.fullView()})`} onClick={() => ws.toggleFullView(pane.id)} testId="workspace-fullview">
        <Icon name="expand" size={15} />
      </ControlButton>
    </div>
  );
}

function ControlButton({ title, onClick, testId, children }: { title: string; onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} data-testid={testId} className="flex h-6 w-6 items-center justify-center rounded text-[13px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900">
      {children}
    </button>
  );
}

/** A tab's content — drawn again only when its tab, its pane's focus or the renderer changes (not on every resize). */
const TabHost = memo(function TabHost({ tab, pane, renderTab }: { tab: Tab; pane: PaneInfo; renderTab: WorkspaceViewProps['renderTab'] }) {
  return <>{renderTab(tab, pane)}</>;
});

const ZONES: Array<{ zone: Zone; cls: string }> = [
  { zone: 'left', cls: 'left-0 top-0 bottom-0 w-1/4' },
  { zone: 'right', cls: 'right-0 top-0 bottom-0 w-1/4' },
  { zone: 'top', cls: 'left-1/4 right-1/4 top-0 h-1/4' },
  { zone: 'bottom', cls: 'left-1/4 right-1/4 bottom-0 h-1/4' },
  { zone: 'center', cls: 'left-1/4 right-1/4 top-1/4 bottom-1/4' },
];
const PREVIEW: Record<Zone, string> = {
  left: 'left-1.5 top-1.5 bottom-1.5 w-[calc(50%-6px)]',
  right: 'right-1.5 top-1.5 bottom-1.5 w-[calc(50%-6px)]',
  top: 'left-1.5 right-1.5 top-1.5 h-[calc(50%-6px)]',
  bottom: 'left-1.5 right-1.5 bottom-1.5 h-[calc(50%-6px)]',
  center: 'inset-1.5',
};
const ZONE_LABEL: Record<Zone, string> = { left: 'Split left', right: 'Split right', top: 'Split up', bottom: 'Split down', center: 'Move here' };

/** The five drop zones over a pane, while a tab (or a row of the shell) is dragged. */
function DropZones({ paneId }: { paneId: string }) {
  const { active, over } = useDndContext();
  const type = (active?.data.current as Drag | undefined)?.type;
  if (type !== 'tab' && type !== 'address') return null;
  const o = over?.data.current as { type?: string; paneId?: string; zone?: Zone } | undefined;
  const overZone = o?.type === 'zone' && o.paneId === paneId ? o.zone! : null;
  return (
    <div className="absolute inset-0 z-20" data-testid="drop-zones">
      {ZONES.map((z) => (
        <ZoneTarget key={z.zone} paneId={paneId} zone={z.zone} className={z.cls} />
      ))}
      {overZone && (
        <div className={`pointer-events-none absolute rounded-lg border-2 border-copper-500 bg-copper-50/70 ${PREVIEW[overZone]}`} data-testid="drop-preview" data-zone={overZone}>
          <span className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-md bg-accent px-2 py-1 text-[12px] font-medium whitespace-nowrap text-on-accent shadow">{ZONE_LABEL[overZone]}</span>
        </div>
      )}
    </div>
  );
}

function ZoneTarget({ paneId, zone, className }: { paneId: string; zone: Zone; className: string }) {
  const { setNodeRef } = useDroppable({ id: `zone:${paneId}:${zone}`, data: { type: 'zone', paneId, zone } });
  return <div ref={setNodeRef} className={`absolute ${className}`} data-testid={`drop-zone-${zone}`} />;
}

/** A workspace key takes its key (true): its default goes, nothing under it sees the key. */
const take = (fn: () => unknown) => () => {
  fn();
  return true;
};

const DIGITS = Array.from({ length: 9 }, (_, i) => i + 1).flatMap((n) => [`alt+Digit${n}`, `mod+Digit${n}`]);

/** The workspace's keys (global: they act on the focused pane wherever the key is typed). */
function useWorkspaceKeys(ws: Workspace) {
  const g = { scope: 'global' as const, group: 'Tabs & panes' };
  const anywhere = { ...g, inInputs: true };
  useShortcut('mod+Backslash', take(() => ws.split()), { ...anywhere, label: 'Split the focused pane to the right' });
  useShortcut('mod+shift+Enter', take(() => ws.toggleFullView()), { ...anywhere, label: 'Full view: the focused pane fills the window, again to go back' });
  useShortcut(['alt+KeyW', 'mod+KeyW'], take(() => ws.closeTab()), { ...g, label: 'Close tab' });
  useShortcut(['alt+shift+KeyT', 'mod+shift+KeyT'], take(() => ws.reopenClosedTab()), { ...anywhere, label: 'Reopen closed tab' });
  useShortcut(DIGITS, (e) => {
    ws.activateIndex(Number(e.code.replace('Digit', '')));
    return true;
  }, { ...g, label: 'Go to tab 1…8 (9 = last)' });
  useShortcut(['alt+BracketRight', 'ctrl+Tab', 'mod+shift+BracketRight'], take(() => ws.cycleTab(1)), { ...g, label: 'Next tab' });
  useShortcut(['alt+BracketLeft', 'ctrl+shift+Tab', 'mod+shift+BracketLeft'], take(() => ws.cycleTab(-1)), { ...g, label: 'Previous tab' });
  useShortcut('mod+alt+ArrowLeft', take(() => ws.focusNeighbour(-1)), { ...anywhere, label: 'Focus the previous pane' });
  useShortcut('mod+alt+ArrowRight', take(() => ws.focusNeighbour(1)), { ...anywhere, label: 'Focus the next pane' });
}
