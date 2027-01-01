/** All documents, the last edited first. The module's root screen, on a phone too. */
import { useMemo } from 'react';
import { Icon, useMe, useModulePath } from '@koles/client';
import { useDocActions, useMay } from './actions.ts';
import { docPath, useDocs, when } from './model.ts';

export function DocsHome() {
  const docs = useDocs();
  const me = useMe();
  const path = useModulePath();
  const { create } = useDocActions();
  const mayCreate = useMay('docs.doc.create');
  const recent = useMemo(() => docs.toSorted((a, b) => b.editedAt.localeCompare(a.editedAt)), [docs]);
  const names = useMemo(() => new Map(me.members.map((m) => [m.id, m.name])), [me.members]);
  const button = mayCreate && (
    <button type="button" onClick={() => create()} data-testid="docs-home-new" className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-on-primary">
      <Icon name="plus" size={14} /> New document
    </button>
  );
  if (!docs.length)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center text-[13px] text-zinc-500" data-testid="docs-empty">
        <Icon name="fileText" size={28} className="text-zinc-300" />
        <p>{mayCreate ? 'Nothing written yet. Everyone you share the space with can write in a document at the same time.' : 'There are no documents for you here.'}</p>
        {button}
      </div>
    );
  return (
    <div className="h-full overflow-y-auto" data-testid="docs-home">
      <div className="mx-auto max-w-3xl px-4 py-6">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h1 className="text-[18px] font-semibold">Documents</h1>
          {button}
        </div>
        <ul className="divide-y divide-zinc-100 border-y border-zinc-100">
          {recent.map((d) => (
            <li key={d.id}>
              <button type="button" onClick={() => path.navigate(docPath(d.id))} data-testid="docs-row" className="flex w-full items-center gap-2.5 px-2 py-2.5 text-left hover:bg-zinc-50">
                <Icon name={d.private ? 'lock' : 'fileText'} size={15} className="text-zinc-400" label={d.private ? 'Only you' : undefined} />
                <span className="min-w-0 flex-1 truncate text-[14px]">{d.title}</span>
                <span className="shrink-0 text-[12px] text-zinc-500">
                  {names.get(d.editedBy) ?? 'Someone'} · {when(d.editedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
