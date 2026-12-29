/**
 * A task from a message (plan § M2; ADR 0018 §7 slot `messageActions`; prototype `store.suggest(…, 'task')`, “Create task
 * from message”):
 *
 *   createTaskAction   the item of a message's menu, in any discussion but a read-only one (an archived channel);
 *   FromMessageDialog  the form it opens — title (the message's first sentence), project, assignee, due, and whether to copy
 *                      the message into the description (off in a private conversation) — drawn by the module's
 *                      background over any screen. Create → `tasks.task.create` with `sourceMessageId`: the server links
 *                      the task to the message (`core.related {kind: 'source'}`, its card under the message) in the same
 *                      transaction — one Undo;
 *   SourceMessage      on the task's page, its Source row: where it came from — the message (its conversation, author, a
 *                      line of it, “Open”) to a reader who sees it, and “a message in a private channel”, without its text or author, to one who does not
 *                      ([[mod-messenger]] «Размещение ≠ доступ»).
 *
 * The message and its conversation are the core's objects (`core.message`, `core.discussion`); nothing of the messenger is
 * imported.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AUDIENCE_MEMBERS,
  Avatar,
  excerpt,
  localToday,
  useEntities,
  useEntity,
  useMe,
  usePeople,
  useSlots,
  useStore,
  useToasts,
  useUndoToast,
  type DiscussionMessage,
  type MessageActionsSlot,
} from '@koles/client';
import { PROJECT, TASK, type ProjectData, type TaskData } from '../shared.ts';
import { flatten, lastEntities, signal, type Project } from './model.ts';
import { useMessage, usePlaceOf } from './discussion.tsx';
import { ReminderListener } from './reminders.tsx';
import { Icon } from './ui.tsx';

const TITLE_WORDS = 11;

/** A task's title from a message: its first sentence without markup and a leading address, at most 11 words. */
export function titleFromMessage(body: string): string {
  const first =
    body
      .split('\n')
      .filter((l) => !l.startsWith('>'))
      .join(' ')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/(\*\*|__|~~|`)/g, '')
      .split(/(?<=[.?!…])\s+/u)
      .map((s) => s.trim())
      .find((s) => s.split(/\s+/).length >= 2) ?? body.trim();
  const t = first
    .replace(/^@\S+\s+/, '')
    .replace(/^(?:can|could|would) (?:you|someone)\s+/i, '')
    .replace(/^please\s+/i, '')
    .replace(/[.?!…]+$/, '')
    .split(/\s+/)
    .slice(0, TITLE_WORDS)
    .join(' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export const fromMessageRequest = signal<{ message: DiscussionMessage; n: number } | null>(null);

/** The menu item: “Create task from message” — not in a read-only conversation, not on a deleted message. */
export const createTaskAction: MessageActionsSlot = (m, ctx) => {
  const disc = m.discussionId ? (ctx.store.visible().get(m.discussionId)?.data as { readOnly?: boolean; archived?: boolean } | undefined) : undefined;
  if (m.deleted || disc?.readOnly || disc?.archived) return [];
  return [{ id: 'create-task', title: 'Create task from message', icon: 'tasks', command: 'tasks.task.create', run: () => fromMessageRequest.set((r) => ({ message: m, n: (r?.n ?? 0) + 1 })) }];
};

/** The module's background: the reminders, and the form a message's menu opens (it may be in any module's screen). */
export function TasksBackground() {
  useEntityLookup();
  return (
    <>
      <ReminderListener />
      <FromMessageDialog />
    </>
  );
}

/**
 * `openEntity` runs outside the module's screen and reads the store through `lastEntities` — set by the palette, and here
 * from the start, so an object (a task's discussion from the messenger's Objects, T1/D31) opens before the palette ever ran.
 */
function useEntityLookup() {
  const store = useStore();
  useEffect(() => {
    if (!lastEntities.get()) lastEntities.set(() => (type: string) => store.entitiesOf(type));
  }, [store]);
}

function FromMessageDialog() {
  const req = fromMessageRequest.use();
  if (!req) return null;
  return <FromMessageForm key={req.n} message={req.message} onClose={() => fromMessageRequest.set(null)} />;
}

/** Live projects, General first (the order of the navigation). */
function useProjects(): Array<ProjectData & { id: string }> {
  const list = useEntities<ProjectData>(PROJECT);
  return useMemo(
    () =>
      list
        .map((e) => flatten(e) as Project)
        .filter((p) => !p.archived)
        .toSorted((a, b) => (a.key === 'GEN' ? -1 : b.key === 'GEN' ? 1 : a.createdAt.localeCompare(b.createdAt))),
    [list],
  );
}

function FromMessageForm({ message, onClose }: { message: DiscussionMessage; onClose: () => void }) {
  const store = useStore();
  const me = useMe();
  const people = usePeople();
  const undo = useUndoToast();
  const toasts = useToasts();
  const projects = useProjects();
  const disc = useEntity<{ audience?: string[] | null; subjectId?: string | null }>(message.discussionId);
  // a message about a task: the new task goes into that task's project; else the first project (General)
  const subject = useEntity<TaskData>(disc?.data.subjectId ?? null);
  const open = disc?.data.audience === null || !!disc?.data.audience?.includes(AUDIENCE_MEMBERS) || !!disc?.data.subjectId;
  const [title, setTitle] = useState(() => titleFromMessage(message.body));
  const [projectId, setProjectId] = useState<string>(() => (subject?.type === TASK ? subject.data.projectId : null) ?? projects[0]?.id ?? '');
  const [assigneeId, setAssigneeId] = useState(me.account.id);
  const [dueOn, setDueOn] = useState('');
  const [copy, setCopy] = useState(open);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t) return setError('The task needs a title.');
    const id = crypto.randomUUID();
    const input: Record<string, unknown> = { id, title: t, projectId: projectId || null, sourceMessageId: message.id };
    if (assigneeId) input.assigneeId = assigneeId;
    if (dueOn) input.dueOn = dueOn;
    if (copy) input.description = `From ${people.author(message)}:\n\n${message.body
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n')}`;
    const h = store.runBatch([{ command: 'tasks.task.create', input }]);
    if (undo) undo.show(h.txId, `Created task “${excerpt(t, 40)}”`, h);
    h.catch((err: unknown) => toasts?.show({ id: `from-message:${id}`, text: `Not created: ${(err as Error).message}` }));
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form role="dialog" aria-modal="true" aria-label="Create task from message" onSubmit={submit} onKeyDown={(e) => e.key === 'Escape' && onClose()} className="flex w-[460px] max-w-[92vw] flex-col gap-3 rounded-xl border border-zinc-200 bg-white p-4 text-[13px] shadow-xl" data-testid="task-from-message">
        <div className="flex items-center">
          <h2 className="flex-1 text-[15px] font-semibold">Create task from message</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded px-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800">
            <Icon.x size={16} />
          </button>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-[11.5px] font-medium text-zinc-500">Title</span>
          {/* oxlint-disable-next-line jsx-a11y/no-autofocus -- the form opens to be filled */}
          <input autoFocus value={title} maxLength={500} onChange={(e) => setTitle(e.target.value)} className="rounded-md border border-zinc-200 px-2.5 py-1.5 outline-none focus:border-copper-400" data-testid="task-from-message-title" />
        </label>
        <div className="grid grid-cols-3 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-[11.5px] font-medium text-zinc-500">Project</span>
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="task-from-message-project">
              <option value="">No project (private)</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11.5px] font-medium text-zinc-500">Assignee</span>
            <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="task-from-message-assignee">
              <option value="">Nobody</option>
              {people.list.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11.5px] font-medium text-zinc-500">Due</span>
            <input type="date" value={dueOn} min={localToday()} onChange={(e) => setDueOn(e.target.value)} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="task-from-message-due" />
          </label>
        </div>
        <label className="flex items-start gap-2 text-[12.5px] text-zinc-600">
          <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} className="mt-0.5" data-testid="task-from-message-copy" />
          <span>
            Copy the message into the description
            {!open && <span className="block text-[11.5px] text-zinc-400">It is from a private conversation: people of the project who are not in it will read it in the task.</span>}
          </span>
        </label>
        <div className="rounded-md bg-zinc-50 px-2 py-1.5 text-[11.5px] text-zinc-500">
          <span className="font-medium">Source:</span> {people.author(message)} — “{excerpt(message.body, 90)}”
        </div>
        {error && <div className="text-[12px] text-red-600">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md px-2.5 py-1 text-[12.5px] hover:bg-zinc-100">
            Cancel
          </button>
          <button type="submit" className="rounded-md bg-primary px-3 py-1 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover" data-testid="task-from-message-create">
            Create
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * Where the task came from (its `sourceMessageId`) — its Source row (prototype TaskView “Source”, merged with M2's line; T1):
 * the message — its conversation, author, a line of it, “Open” to the message itself (`?m=`, scrolled to and lit) — to a
 * reader who sees it, and “a message in a private channel”, without its text or author, to one who does not.
 */
export function SourceMessage({ messageId }: { messageId: string }) {
  const host = useSlots();
  const people = usePeople();
  const src = useMessage(messageId);
  const place = usePlaceOf(src.state === 'seen' ? src.message : undefined);
  if (src.state === 'loading') return <span className="text-[12px] text-zinc-400">…</span>;
  if (src.state === 'hidden') {
    return (
      <span className="inline-flex items-center gap-1.5 pt-0.5 text-[12.5px] text-zinc-500" data-testid="task-source" data-private>
        <Icon.lock size={11} /> From a message in a private channel
      </span>
    );
  }
  const m = src.message;
  return (
    <div className="min-w-0 pt-0.5 text-[12.5px] text-zinc-600" data-testid="task-source">
      <button type="button" onClick={() => host.open(messageId)} className="inline-flex max-w-full items-center gap-1 text-left font-medium text-copper-700 hover:underline" data-testid="task-source-open">
        <span className="truncate">Message{place ? ` in ${place}` : ''}</span> <Icon.arrowOut size={11} />
      </button>
      <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
        <Avatar id={m.authorName ?? m.authorId} name={people.author(m)} size={16} />
        <span className="shrink-0 font-medium" data-testid="task-source-author">
          {people.author(m)}
        </span>
      </div>
      <div className="line-clamp-2 text-zinc-500" data-testid="task-source-text">
        “{excerpt(m.body, 160)}”
      </div>
    </div>
  );
}
