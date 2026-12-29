/**
 * Bulk actions over a selection (prototype tasks/BulkBar.tsx, K2): one batch, one toast, one Undo. Shown when more
 * than one task is selected; every button is also a key (the hint).
 */
import { Icon } from './ui.tsx';
import { useEffect } from 'react';
import { useStore, UndoToast } from '@koles/client';
import { bulkGroup, notice, undoBulkGroup, useBulkGroup, type Actions } from './actions.ts';
import type { PickerKind } from './model.ts';

export function BulkBar({ ids, actions, onClear, onPick, solo }: { ids: string[]; actions: Actions; onClear: () => void; onPick: (kind: PickerKind, anchor: HTMLElement) => void; solo: boolean }) {
  const btn = (kind: PickerKind | null, label: string, hint: string, run?: () => void) => (
    <button
      type="button"
      key={label}
      data-bulk={kind ?? label.toLowerCase()}
      title={`${label} (${hint})`}
      onClick={(e) => (run ? run() : kind && onPick(kind, e.currentTarget))}
      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] text-zinc-800 hover:bg-zinc-100"
    >
      {label}
      <span className="text-[10.5px] text-zinc-400">{hint}</span>
    </button>
  );
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-16 z-20 flex justify-center px-4" data-testid="bulk-bar">
      <div className="pointer-events-auto flex max-w-full items-center gap-0.5 overflow-x-auto rounded-xl border border-zinc-200 bg-white p-1 shadow-lg shadow-zinc-900/10">
        <span className="px-2 text-[12.5px] font-medium whitespace-nowrap tabular-nums" data-testid="bulk-count">
          {ids.length} selected
        </span>
        <span className="mx-0.5 h-5 w-px bg-zinc-200" />
        {btn(null, 'Done', 'Space', () => actions.toggleDone(ids))}
        {btn('status', 'Status', 'S')}
        {!solo && btn('assignee', 'Assign', 'A')}
        {btn('priority', 'Priority', 'P')}
        {btn('labels', 'Labels', 'L')}
        {btn('when', 'When', 'W')}
        {btn('deadline', 'Deadline', 'D')}
        {btn('project', 'Project', 'M')}
        {btn(null, 'Trash', '⌫', () => {
          actions.trash(ids);
          onClear();
        })}
        <span className="mx-0.5 h-5 w-px bg-zinc-200" />
        <button type="button" onClick={onClear} className="rounded-md px-1.5 py-1 text-[12px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Clear selection (Esc)" data-testid="bulk-clear">
          <Icon.x size={13} />
        </button>
      </div>
    </div>
  );
}

/** The toast of a bulk action split into several batches (its Undo reverts all of them) and short notices. */
export function ModuleToasts() {
  const store = useStore();
  const g = useBulkGroup();
  const n = notice.use();
  useEffect(() => {
    if (!n) return undefined;
    const t = setTimeout(() => notice.set((cur) => (cur === n ? null : cur)), 8000);
    return () => clearTimeout(t);
  }, [n]);
  return (
    <>
      {g && (
        <UndoToast
          toast={g.state === 'done' || g.state === 'undoing' ? { kind: 'done', txId: g.txIds.at(-1)!, label: g.label, at: g.at, undoing: g.state === 'undoing' } : { kind: g.state === 'undone' ? 'undone' : 'failed', text: g.text ?? '', at: g.at }}
          onUndo={() => undoBulkGroup(store)}
          onClose={() => bulkGroup.set(null)}
        />
      )}
      {n && (
        <div role="status" className="fixed top-3 left-1/2 z-40 max-w-[90vw] -translate-x-1/2 rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-[12.5px] text-amber-800 shadow" data-testid="tasks-notice">
          {n.text}
          <button type="button" onClick={() => notice.set(null)} className="ml-2 text-amber-500 hover:text-amber-800" aria-label="dismiss">
            <Icon.x size={13} />
          </button>
        </div>
      )}
    </>
  );
}
