/** What a person does with a document besides writing in it. */
import { useMemo } from 'react';
import { newId, useMe, useModulePath, useStore, useUndoToast } from '@koles/client';
import { docPath } from './model.ts';

/** The document this tab has just made: its name is selected, to be typed over. */
let fresh: string | null = null;
export const isFresh = (id: string) => fresh === id;
export const notFresh = () => void (fresh = null);

export const UNTITLED = 'Untitled';

export function useDocActions() {
  const store = useStore();
  const undo = useUndoToast();
  const path = useModulePath();
  return useMemo(() => {
    const run = (command: string, input: { id: string; [k: string]: unknown }, label: string, expectedVersion?: number) => {
      const h = store.runBatch([{ command, input, ...(expectedVersion !== undefined && { expectedVersion }) }]);
      if (undo) undo.show(h.txId, label, h);
      else h.catch(() => undefined); // the store keeps the error
    };
    return {
      create: (isPrivate = false) => {
        const id = newId();
        fresh = id;
        store.run('docs.doc.create', { id, title: UNTITLED, ...(isPrivate && { private: true }) });
        path.navigate(docPath(id));
      },
      rename: (id: string, title: string, version: number | undefined) => run('docs.doc.update', { id, title }, `Renamed to “${title}”`, version),
      share: (id: string, isPrivate: boolean) => run('docs.doc.update', { id, private: isPrivate }, isPrivate ? 'Only you see it now' : 'Everyone in the space sees it now'),
      remove: (id: string, title: string) => {
        run('docs.doc.delete', { id }, `“${title}” is in Trash`);
        path.navigate('');
      },
      restoreVersion: (id: string, version: string, when: string) => run('docs.doc.restoreVersion', { id, version }, `The text is as it was ${when}`),
      /** Without `version` — the text as it is now. Not in the undo: nothing of the document changes. */
      nameVersion: (id: string, name: string | null, version?: string) => store.runBatch([{ command: 'docs.doc.nameVersion', input: { id, name, ...(version && { version }) } }]),
    };
  }, [store, undo, path]);
}

/** May this person run the command? The server decides; this only hides what it would refuse. */
export const useMay = (command: string) => useMe().commands.some((c) => c.name === command);
