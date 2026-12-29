/**
 * A pane's tab bar (prototype `workspace/Pane.tsx` TabBar / TabItem): tabs sortable by drag (and onto another pane — the
 * workspace's `DndContext`), × and middle-click close, a double-click on a tab or on the empty bar — full view; on the
 * right: new tab, split, full view (⤢) — or, in full view, «Exit full view · N panes hidden».
 */
import type { ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Icon, type IconName } from '../icons.tsx';
import type { PaneNode, Tab } from './layout.ts';
import type { Workspace } from './store.ts';

export interface TabTitle {
  title: string;
  icon?: IconName;
  /** Shown faint after the title (a subpath). */
  hint?: string;
}

/** A tab being dragged (the `data` of its sortable). */
export interface TabDrag {
  type: 'tab';
  tabId: string;
  paneId: string;
  label: string;
}

const isMac = () => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
export const kbd = {
  split: () => (isMac() ? '⌘\\' : 'Ctrl+\\'),
  fullView: () => (isMac() ? '⌘⇧↵' : 'Ctrl+Shift+Enter'),
  closeTab: () => (isMac() ? '⌥W' : 'Alt+W'),
};

export function TabBar({ ws, pane, focused, multi, fullView, hiddenPanes, titleOf, newTabPath }: { ws: Workspace; pane: PaneNode; focused: boolean; multi: boolean; fullView: boolean; hiddenPanes: number; titleOf: (path: string) => TabTitle; newTabPath: () => string }) {
  const { setNodeRef, isOver } = useDroppable({ id: `tabbar:${pane.id}`, data: { type: 'tabbar', paneId: pane.id } });
  return (
    <div className="flex h-9 shrink-0 items-stretch border-b border-zinc-200 bg-zinc-50" data-testid="tab-bar">
      <SortableContext items={pane.tabs.map((t) => `tab:${t.id}`)} strategy={horizontalListSortingStrategy}>
        <div className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]" role="tablist">
          {pane.tabs.map((tab) => (
            <TabItem key={tab.id} ws={ws} tab={tab} paneId={pane.id} active={tab.id === pane.activeTabId} focused={focused && multi} title={titleOf(tab.path)} />
          ))}
        </div>
      </SortableContext>
      <div ref={setNodeRef} className={`flex min-w-6 flex-1 items-center gap-0.5 px-1 ${isOver ? 'bg-copper-50' : ''}`} onDoubleClick={(e) => e.target === e.currentTarget && ws.toggleFullView(pane.id)} data-testid="tab-bar-rest">
        <BarButton title="New tab" onClick={() => ws.openTab(newTabPath(), pane.id)} testId="pane-new-tab">
          <Icon name="plus" size={16} />
        </BarButton>
        <span className="h-full flex-1" onDoubleClick={() => ws.toggleFullView(pane.id)} />
        {fullView ? (
          <button
            type="button"
            onClick={() => ws.toggleFullView(pane.id)}
            title={`Exit full view (${kbd.fullView()})`}
            className="flex h-6 items-center gap-1.5 rounded-md border border-copper-200 bg-copper-50/60 px-2 text-[12px] font-medium text-copper-700 hover:bg-copper-50"
            data-testid="pane-exit-fullview"
          >
            <Icon name="shrink" size={14} /> Exit full view
            {hiddenPanes > 0 && (
              <span className="font-normal text-zinc-500">
                · {hiddenPanes} {hiddenPanes === 1 ? 'pane' : 'panes'} hidden
              </span>
            )}
          </button>
        ) : (
          <>
            <BarButton title={`Split right (${kbd.split()})`} onClick={() => ws.split(pane.id)} testId="pane-split">
              <Icon name="split" size={16} />
            </BarButton>
            <BarButton title={`Full view (${kbd.fullView()})`} onClick={() => ws.toggleFullView(pane.id)} testId="pane-fullview">
              <Icon name="expand" size={15} />
            </BarButton>
          </>
        )}
      </div>
    </div>
  );
}

function BarButton({ title, onClick, testId, children }: { title: string; onClick: () => void; testId: string; children: ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} data-testid={testId} className="flex h-6 w-6 items-center justify-center rounded text-[13px] text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-900">
      {children}
    </button>
  );
}

function TabItem({ ws, tab, paneId, active, focused, title }: { ws: Workspace; tab: Tab; paneId: string; active: boolean; focused: boolean; title: TabTitle }) {
  const data: TabDrag = { type: 'tab', tabId: tab.id, paneId, label: title.title };
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: `tab:${tab.id}`, data });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...attributes}
      {...listeners}
      role="tab"
      aria-selected={active}
      tabIndex={0}
      onClick={() => ws.activateTab(paneId, tab.id)}
      onDoubleClick={() => ws.toggleFullView(paneId)}
      onAuxClick={(e) => e.button === 1 && ws.closeTab(tab.id)}
      title={title.hint ? `${title.title} · ${title.hint}` : title.title}
      className={`group relative flex max-w-[220px] min-w-[96px] shrink-0 cursor-default items-center gap-1.5 border-r border-zinc-200 pr-1 pl-2.5 text-[12.5px] outline-none select-none ${active ? 'bg-white text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'} ${isDragging ? 'z-10 opacity-50' : ''}`}
      data-testid="tab"
      data-tab-id={tab.id}
      data-path={tab.path}
      data-active={active ? 'true' : 'false'}
    >
      {active && <span className={`absolute inset-x-0 top-0 h-[2px] ${focused ? 'bg-copper-500' : 'bg-zinc-300'}`} />}
      {title.icon && <Icon name={title.icon} size={14} className={active ? 'text-copper-600' : 'opacity-80'} />}
      <span className="min-w-0 flex-1 truncate" data-testid="tab-title">
        {title.title}
        {title.hint && <span className="ml-1 text-zinc-400">{title.hint}</span>}
      </span>
      <button
        type="button"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          ws.closeTab(tab.id);
        }}
        title={`Close tab (${kbd.closeTab()})`}
        aria-label="Close tab"
        data-testid="tab-close"
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-[11px] text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900 ${active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
      >
        <Icon name="x" size={13} />
      </button>
    </div>
  );
}
