/**
 * One document: its name, who sees it, and the editor. The name is an ordinary field — two people who rename it at once choose
 * between the two (ADR 0028), while the text below merges by itself.
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { EditConflict, Icon, useEntity, useMe, useSteadyCaret, useTextEdit } from '@koles/client';
import { isFresh, notFresh, useDocActions, useMay } from './actions.ts';
import { History } from './history.tsx';
import { docOf, type Doc } from './model.ts';
import { TITLE_MAX } from '../shared.ts';

const Editor = lazy(() => import('./editor.tsx'));

export function DocScreen({ id }: { id: string }) {
  const e = useEntity(id);
  const now = e ? docOf(e) : null;
  // A document that goes away while it is open stays on the screen: somebody may have a sentence in it that was not stored.
  const [last, setLast] = useState<{ doc: Doc; here: boolean; life: number } | null>(null);
  if (now && (!last || last.doc.title !== now.title || last.doc.version !== now.version || last.doc.private !== now.private || !last.here)) setLast({ doc: now, here: true, life: (last?.life ?? 0) + (last && !last.here ? 1 : 0) });
  if (!now && last?.here) setLast({ ...last, here: false });
  const doc = now ?? last?.doc;
  const [history, setHistory] = useState(false);
  if (!doc)
    return (
      <div className="flex h-full items-center justify-center p-8 text-[13px] text-zinc-500" data-testid="doc-missing">
        This document is not available.
      </div>
    );
  return (
    <div className="flex h-full flex-col" data-testid="doc" data-doc={id}>
      <header className="flex items-start gap-2 border-b border-zinc-100 px-4 py-2">
        <Title key={id} doc={doc} disabled={!now} />
        {now && <Menu doc={doc} history={history} onHistory={() => setHistory(!history)} />}
      </header>
      <div className="relative flex min-h-0 flex-1">
        <div className="min-w-0 flex-1">
          {doc.version > 0 ? (
            <Suspense fallback={<Opening />}>
              <Editor key={last?.life ?? 0} id={id} gone={!now} />
            </Suspense>
          ) : (
            <Opening />
          )}
        </div>
        {history && now && <History doc={now} onClose={() => setHistory(false)} />}
      </div>
    </div>
  );
}

export function Opening({ text = 'Opening…' }: { text?: string }) {
  return (
    <div className="p-8 text-center text-[13px] text-zinc-500" data-testid="doc-opening">
      {text}
    </div>
  );
}

function Title({ doc, disabled }: { doc: Doc; disabled: boolean }) {
  const { rename } = useDocActions();
  const mayEdit = useMay('docs.doc.update');
  const edit = useTextEdit({ id: doc.id, field: 'title', now: doc.title, tidy: (x) => x.trim() || doc.title, save: (x, version) => rename(doc.id, x, version) });
  const input = useRef<HTMLInputElement>(null);
  const text = edit.text ?? doc.title;
  const typed = useSteadyCaret(input, text);
  useEffect(() => {
    if (!isFresh(doc.id)) return;
    notFresh();
    input.current?.focus();
    input.current?.select();
  }, [doc.id]);
  return (
    <div className="min-w-0 flex-1">
      <input
        ref={input}
        value={text}
        readOnly={!mayEdit || disabled}
        maxLength={TITLE_MAX}
        aria-label="Title"
        data-testid="doc-title"
        onFocus={() => mayEdit && !disabled && edit.open()}
        onChange={(e) => {
          typed();
          edit.change(e.target.value);
        }}
        onBlur={() => edit.commit()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
            e.currentTarget.closest('[data-testid="doc"]')?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
          }
          if (e.key === 'Escape') {
            edit.cancel();
            e.currentTarget.blur();
          }
        }}
        className="-mx-1 w-full truncate rounded-md bg-transparent px-1 py-0.5 text-[20px] font-semibold outline-none hover:bg-zinc-50 focus:bg-zinc-50"
      />
      <EditConflict edit={edit} what="title" />
    </div>
  );
}

function Menu({ doc, history, onHistory }: { doc: Doc; history: boolean; onHistory: () => void }) {
  const me = useMe();
  const { share, remove } = useDocActions();
  const mayEdit = useMay('docs.doc.update');
  const mayDelete = useMay('docs.doc.delete');
  const mine = doc.createdBy === me.account.id;
  const button = 'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12.5px] text-zinc-600 hover:bg-zinc-100 disabled:hover:bg-transparent';
  return (
    <div className="flex shrink-0 items-center gap-1 pt-0.5">
      {mayEdit && doc.version > 0 && (
        <button type="button" data-testid="doc-history" aria-expanded={history} aria-label="History" title="History: the text as it was" onClick={onHistory} className={`${button} ${history ? 'bg-zinc-100' : ''}`}>
          <Icon name="history" size={14} />
        </button>
      )}
      <button
        type="button"
        data-testid="doc-private"
        aria-pressed={doc.private}
        disabled={!mine || !mayEdit}
        title={mine ? (doc.private ? 'Only you see it. Open it to the space' : 'Everyone in the space sees it. Make it private') : 'Its author decides who sees it'}
        onClick={() => share(doc.id, !doc.private)}
        className={button}
      >
        <Icon name={doc.private ? 'lock' : 'users'} size={14} /> {doc.private ? 'Only me' : 'Everyone'}
      </button>
      {mayDelete && (mine || me.role === 'owner' || me.role === 'admin') && (
        <button type="button" data-testid="doc-delete" aria-label="Delete the document" title="Delete" onClick={() => remove(doc.id, doc.title)} className={button}>
          <Icon name="trash" size={14} />
        </button>
      )}
    </div>
  );
}
