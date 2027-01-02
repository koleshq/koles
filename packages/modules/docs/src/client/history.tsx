/**
 * The history of a document, next to it (ADR 0030 §10): versions the server kept and the ones people named, what each has that the
 * text does not, and the way back. It is asked for when the panel opens and again when the document changes: nobody else needs it.
 */
import { useEffect, useMemo, useState } from 'react';
import { DiffView, Icon, useMe, useStore } from '@koles/client';
import type { DocVersion, DocVersions, DocVersionText } from '../shared.ts';
import { useDocActions } from './actions.ts';
import { moment, type Doc } from './model.ts';

const button = 'rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[12.5px] hover:bg-zinc-50 disabled:opacity-50';

export function History({ doc, onClose }: { doc: Doc; onClose: () => void }) {
  const store = useStore();
  const me = useMe();
  const { nameVersion } = useDocActions();
  const [list, setList] = useState<DocVersions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [asked, setAsked] = useState(0);
  const names = useMemo(() => new Map(me.members.map((m) => [m.id, m.name])), [me.members]);
  const { id, version } = doc;
  useEffect(() => {
    const ac = new AbortController();
    store
      .http<{ result: DocVersions }>('POST', '/v1/queries/docs.doc.versions', { input: { id } }, { signal: ac.signal })
      .then(({ result }) => {
        // what was opened below the first page stays
        setList((was) => {
          const last = result.versions.at(-1);
          const older = last && result.more ? (was?.versions ?? []).filter((v) => v.keptAt < last.keptAt) : [];
          return { ...result, versions: [...result.versions, ...older], more: older.length ? was!.more : result.more };
        });
        setError(null);
      })
      .catch((e: unknown) => !ac.signal.aborted && setError((e as Error).message));
    return () => ac.abort();
  }, [store, id, version, asked]);
  const older = () => {
    store
      .http<{ result: DocVersions }>('POST', '/v1/queries/docs.doc.versions', { input: { id, before: list!.versions.at(-1)!.keptAt } })
      .then(({ result }) => setList((was) => was && { ...result, versions: [...was.versions, ...result.versions.filter((v) => !was.versions.some((w) => w.id === v.id))] }))
      .catch((e: unknown) => setError((e as Error).message));
  };
  const again = () => setAsked((n) => n + 1);
  return (
    <aside aria-label="History" data-testid="doc-versions" className="flex w-96 shrink-0 flex-col border-l border-zinc-200 bg-white max-md:absolute max-md:inset-0 max-md:z-10 max-md:w-full max-md:border-l-0">
      <div className="flex items-center gap-2 border-b border-zinc-100 px-4 py-2">
        <h2 className="min-w-0 flex-1 text-[14px] font-semibold">History</h2>
        <button type="button" className={button} data-testid="doc-version-new" onClick={() => setNaming(!naming)}>
          Name this version
        </button>
        <button type="button" aria-label="Close the history" data-testid="doc-versions-close" onClick={onClose} className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100">
          <Icon name="x" size={14} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {naming && (
          <div className="border-b border-zinc-100 px-4 py-2">
            <NameForm
              was=""
              onCancel={() => setNaming(false)}
              onSave={(name) => {
                setNaming(false);
                if (name) nameVersion(id, name).then(again, () => undefined); // the store keeps the error
              }}
            />
          </div>
        )}
        {error && (
          <p role="alert" className="px-4 py-2 text-[12.5px] text-red-700">
            Could not read the history: {error}
          </p>
        )}
        <p className="px-4 pt-3 pb-2 text-[12px] text-zinc-500">
          While people write, the text is kept every ten minutes or so{list && `, for ${list.days} days`}. A version with a name stays for good.
        </p>
        {list && !list.versions.length && (
          <p className="px-4 py-6 text-center text-[13px] text-zinc-500" data-testid="doc-versions-none">
            No earlier versions yet.
          </p>
        )}
        <ul>
          {list?.versions.map((v) => (
            <li key={v.id} className="border-t border-zinc-100">
              <button type="button" data-testid="doc-version" aria-expanded={open === v.id} onClick={() => setOpen(open === v.id ? null : v.id)} className={`block w-full px-4 py-2 text-left hover:bg-zinc-50 ${open === v.id ? 'bg-zinc-50' : ''}`}>
                <span className="block truncate text-[13px] font-medium first-letter:uppercase">{v.name ?? moment(v.editedAt)}</span>
                <span className="block truncate text-[12px] text-zinc-500 first-letter:uppercase">
                  {v.name ? `${moment(v.editedAt)} · ` : ''}
                  {names.get(v.editedBy) ?? 'Someone'}
                </span>
              </button>
              {open === v.id && <Version doc={doc} version={v} onNamed={again} />}
            </li>
          ))}
        </ul>
        {list?.more && (
          <div className="border-t border-zinc-100 px-4 py-3 text-center">
            <button type="button" className={button} data-testid="doc-versions-older" onClick={older}>
              Older
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

/** One version: what would change if the text went back to it. */
function Version({ doc, version, onNamed }: { doc: Doc; version: DocVersion; onNamed: () => void }) {
  const store = useStore();
  const { restoreVersion, nameVersion } = useDocActions();
  const [read, setRead] = useState<DocVersionText | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    store
      .http<{ result: DocVersionText }>('POST', '/v1/queries/docs.doc.version', { input: { id: doc.id, version: version.id } }, { signal: ac.signal })
      .then(({ result }) => {
        setRead(result);
        setError(null);
      })
      .catch((e: unknown) => !ac.signal.aborted && setError((e as Error).message));
    return () => ac.abort();
  }, [store, doc.id, doc.version, version.id]);
  if (error)
    return (
      <p role="alert" className="px-4 pb-3 text-[12.5px] text-red-700">
        Could not read this version: {error}
      </p>
    );
  if (read?.text === undefined || read.current.text === undefined) return <p className="px-4 pb-3 text-[12.5px] text-zinc-500">{read ? 'The text is closed to you.' : 'Opening…'}</p>;
  const same = read.text === read.current.text;
  return (
    <div className="bg-zinc-50 px-4 pb-3">
      {same ? (
        <p className="text-[12.5px] text-zinc-500">The text says the same now.</p>
      ) : (
        <>
          <p className="mb-1 text-[11.5px] text-zinc-500">− only in the text now, + only in this version</p>
          <DiffView from={read.current.text} to={read.text} brief className="max-h-80" />
        </>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {!same && (
          <button type="button" className={`${button} border-transparent! bg-primary! font-medium text-on-primary`} data-testid="doc-version-restore" onClick={() => restoreVersion(doc.id, version.id, moment(version.editedAt))}>
            Restore this version
          </button>
        )}
        <button type="button" className={button} data-testid="doc-version-name" onClick={() => setNaming(!naming)}>
          {version.name ? 'Rename' : 'Name it'}
        </button>
      </div>
      {naming && (
        <div className="mt-2">
          <NameForm
            was={version.name ?? ''}
            onCancel={() => setNaming(false)}
            onSave={(name) => {
              setNaming(false);
              if (name !== (version.name ?? '')) nameVersion(doc.id, name || null, version.id).then(onNamed, () => undefined);
            }}
          />
        </div>
      )}
    </div>
  );
}

function NameForm({ was, onSave, onCancel }: { was: string; onSave: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(was);
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(name.trim());
      }}
    >
      <input
        // the person has just asked for this field
        // oxlint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        value={name}
        maxLength={100}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
        }}
        placeholder="Sent to the client"
        aria-label="Name of the version"
        data-testid="doc-version-input"
        className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[13px] outline-none"
      />
      <button type="submit" className={button}>
        {was && !name.trim() ? 'Remove the name' : 'Save'}
      </button>
      {was && !name.trim() && <p className="w-full text-[11.5px] text-zinc-500">Without a name this version goes when its days are over.</p>}
    </form>
  );
}
