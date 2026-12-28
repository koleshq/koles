import { useStore, useUndoToast } from '@koles/client';

/** One command as its own transaction, with the shared Undo toast (ADR 0016 §4, `useUndoToast`). */
export function useCommand() {
  const store = useStore();
  const undo = useUndoToast();
  return (command: string, input: Record<string, unknown>, label: string): void => {
    const h = store.runBatch([{ command, input }]);
    if (undo) undo.show(h.txId, label, h);
    else h.catch(() => undefined); // a refusal rolls the prediction back; the store keeps the error
  };
}
