/**
 * The editor of a document: TipTap over the Yjs document the core keeps the same for everyone (ADR 0030, `useCollab`). Its schema
 * is `format/extensions.ts`, the one the server reads the text with. ⌘Z takes back what this person wrote, not the others.
 */
import { useEffect, useMemo, useState } from 'react';
import { Collaboration } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { personColours, useMe } from '@koles/client';
import { caretColour, useCollab, type CollabSession, type CollabState } from '@koles/client/collab';
import { BODY, extensions } from '../format/extensions.ts';
import { Opening } from './doc.tsx';
import { Toolbar } from './toolbar.tsx';

const TEXT = [
  'min-h-full px-4 pt-5 pb-32 text-[15px] leading-relaxed outline-none',
  '[&>*]:mx-auto [&>*]:max-w-3xl [&>*+*]:mt-3',
  '[&_h1]:text-[24px] [&_h1]:font-semibold [&_h1]:leading-tight [&>h1+*]:mt-2 [&>*+h1]:mt-7',
  '[&_h2]:text-[19px] [&_h2]:font-semibold [&_h2]:leading-tight [&>*+h2]:mt-6 [&_h3]:text-[16px] [&_h3]:font-semibold [&>*+h3]:mt-5',
  '[&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold',
  '[&_ul]:list-disc [&_ul]:pl-6 [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1',
  '[&_ul[data-type=taskList]]:list-none [&_ul[data-type=taskList]]:pl-0.5 [&_ul[data-type=taskList]_li]:flex [&_ul[data-type=taskList]_li]:gap-2.5 [&_ul[data-type=taskList]_li>div]:min-w-0 [&_ul[data-type=taskList]_li>div]:flex-1 [&_li[data-checked=true]>div>p]:text-zinc-400 [&_li[data-checked=true]>div>p]:line-through',
  '[&_blockquote]:border-l-2 [&_blockquote]:border-zinc-300 [&_blockquote]:pl-4 [&_blockquote]:text-zinc-600',
  '[&_code]:rounded [&_code]:bg-zinc-100 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[13px]',
  '[&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-zinc-100 [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_a]:text-copper-700 [&_a]:underline [&_a]:underline-offset-2 [&_hr]:my-6 [&_hr]:border-zinc-200',
].join(' ');

/** Somebody's caret with their name. The name is text: whatever it says, it is not markup. */
function caret(user: { name?: string; color?: string }) {
  const at = document.createElement('span');
  at.className = 'pointer-events-none relative -mx-px border-x border-current';
  at.style.color = user.color ?? 'gray';
  at.dataset.testid = 'doc-caret';
  const label = document.createElement('span');
  label.className = 'absolute -top-[1.35em] -left-px rounded rounded-bl-none px-1 text-[11px] leading-[1.35] font-medium whitespace-nowrap text-white select-none';
  label.style.backgroundColor = user.color ?? 'gray';
  label.textContent = user.name ?? 'Someone';
  at.append(label);
  return at;
}

export default function DocEditor({ id, gone }: { id: string; gone: boolean }) {
  const c = useCollab(id);
  if (!c?.state.ready) {
    if (c?.state.status === 'offline') return <Opening text="No connection. The document opens when it is back." />;
    return c?.state.status === 'closed' ? <Opening text={c.state.error?.message ?? 'This document is not available.'} /> : <Opening />;
  }
  return <Text session={c.session} state={gone ? { ...c.state, status: 'closed', write: false } : c.state} />;
}

function Text({ session, state }: { session: CollabSession; state: CollabState }) {
  const me = useMe();
  const editor = useEditor(
    {
      extensions: [
        ...extensions(),
        Collaboration.configure({ document: session.doc, field: BODY }),
        CollaborationCaret.configure({
          provider: session,
          // the others see the name their server gives them (`doc.aware`), not this one
          user: { id: me.account.id, name: me.account.name, color: caretColour(me.account.id) },
          render: caret,
          selectionRender: (user: { color?: string }) => ({ style: `background-color: color-mix(in srgb, ${user.color ?? 'gray'} 22%, transparent)` }),
        }),
      ],
      editable: state.write,
      editorProps: { attributes: { class: TEXT, 'aria-label': 'Text of the document', 'aria-multiline': 'true', role: 'textbox', 'data-testid': 'doc-text' } },
    },
    [session],
  );
  useEffect(() => {
    if (editor.isEditable !== state.write) editor.setEditable(state.write, false);
  }, [editor, state.write]);
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-zinc-100 px-4 py-1">
        <div className="min-w-0 flex-1 overflow-x-auto">{state.write && <Toolbar editor={editor} />}</div>
        <Present session={session} />
        <Status state={state} />
      </div>
      <Trouble state={state} editor={editor} />
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <EditorContent editor={editor} className="min-h-full" />
      </div>
    </div>
  );
}

const STATUS: Record<CollabState['status'], string> = { connecting: 'Connecting…', live: 'Saved', offline: 'Offline', closed: 'Closed' };

function Status({ state }: { state: CollabState }) {
  const text = state.status === 'live' ? (!state.write ? 'Read only' : state.error ? 'Not saved' : state.unsent ? 'Saving…' : 'Saved') : STATUS[state.status];
  const title = state.status === 'offline' ? (state.unsent ? 'What you typed is kept in this tab and is sent when the connection is back. Do not close it' : 'You see the text as it was when the connection was lost') : undefined;
  return (
    <span role="status" data-testid="doc-status" data-unsent={state.unsent || undefined} title={title} className={`shrink-0 text-[12px] ${state.error || (state.status === 'offline' && state.unsent) ? 'text-amber-700' : 'text-zinc-500'}`}>
      {text}
    </span>
  );
}

/** What stands between the text and the server, and the way not to lose it. */
function Trouble({ state, editor }: { state: CollabState; editor: Editor }) {
  const [copied, setCopied] = useState(false);
  const lost = state.unsent && (state.status === 'closed' || !!state.error);
  if (!lost && state.status !== 'closed') return null;
  const why =
    state.status === 'closed'
      ? 'This document was deleted, or is not shared with you any more.'
      : state.error?.code === 'body_too_large' || state.error?.code === 'quota_exceeded'
        ? 'That is too much text for one document: take some of it out.'
        : `The server does not take your changes: ${state.error?.message ?? 'try again later'}.`;
  return (
    <div role="alert" data-testid="doc-trouble" className="flex flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2 text-[13px] text-zinc-800">
      <span>
        {why} {lost && 'What you typed last is not saved.'}
      </span>
      {lost && (
        <button
          type="button"
          onClick={() => void navigator.clipboard.writeText(editor.getText({ blockSeparator: '\n\n' })).then(() => setCopied(true), () => undefined)}
          className="rounded-md border border-zinc-300 bg-white px-2 py-0.5 hover:bg-zinc-50"
        >
          {copied ? 'Copied' : 'Copy the text'}
        </button>
      )}
    </div>
  );
}

interface Person {
  id: string;
  name: string;
}

/** Who else has the document open. */
function Present({ session }: { session: CollabSession }) {
  const me = useMe();
  const [people, setPeople] = useState<readonly Person[]>([]);
  useEffect(() => {
    const read = () => {
      const all = new Map<string, Person>();
      for (const s of session.awareness.getStates().values()) {
        const user = (s as { user?: Person }).user;
        if (user?.id && user.id !== me.account.id) all.set(user.id, user);
      }
      const next = [...all.values()].toSorted((a, b) => a.name.localeCompare(b.name));
      setPeople((was) => (was.map((p) => p.id).join() === next.map((p) => p.id).join() ? was : next));
    };
    read();
    session.awareness.on('change', read);
    return () => session.awareness.off('change', read);
  }, [session, me.account.id]);
  const names = useMemo(() => people.map((p) => p.name).join(', '), [people]);
  if (!people.length) return null;
  return (
    <span className="flex shrink-0 -space-x-1.5" title={`${names} — here now`} data-testid="doc-present" role="img" aria-label={`Here now: ${names}`}>
      {people.slice(0, 5).map((p) => (
        <span key={p.id} className="inline-flex size-6 items-center justify-center rounded-full text-[11px] font-semibold ring-2 ring-white" style={personColours(p.id)}>
          {p.name.slice(0, 1).toUpperCase()}
        </span>
      ))}
      {people.length > 5 && <span className="pl-2.5 text-[12px] leading-6 text-zinc-500">+{people.length - 5}</span>}
    </span>
  );
}
