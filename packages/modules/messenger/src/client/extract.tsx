/**
 * The extract chip (mod-messenger-ux «Извлечение — тихий чип под сообщением»; prototype `components/ExtractChip.tsx`,
 * `store.confirmExtraction`; ADR 0018 §4, ADR 0010 п.2 — AI proposes, a person confirms):
 *
 *   under a message that reads like a decision or a task (`domain/suggest.ts#looksLike` — no request, nothing leaves the
 *   browser) a quiet “✦ Looks like a decision → Record” / “… a task → Create”; its button asks the server's extraction for
 *   the plan of that message (`POST /v1/ai/plan {intent: 'extract', sources: [id]}` — the provider decides, its badge is
 *   shown) and opens the form prefilled from the plan's step; the person edits and confirms → the step is applied
 *   (`/v1/ai/apply`: one transaction, source `ai`, one Undo). Nothing is created before that. × hides the chip for this
 *   person on this device. Once the object exists (it links to the message) the chip says so and opens it.
 *
 * The task form reads the people and the `tasks.project` objects of the store; the task itself is the tasks module's
 * command (`tasks.task.create` with `sourceMessageId`), run by the person — never imported.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Icon,
  AUDIENCE_MEMBERS,
  AiSourceBadge,
  aiApply,
  aiPlan,
  excerpt,
  localToday,
  useAiEnabled,
  useEntity,
  useMe,
  usePeople,
  useSlots,
  useStore,
  useToasts,
  useUndoToast,
  type AiPlan,
  type ClientRelation,
  type FileEntity,
  type MessageEntity,
  type SyncStore,
} from '@koles/client';
import { DECISION } from '../shared.ts';
import { looksLike, type LooksLike } from '../domain/suggest.ts';
import { DecisionFields, useProjects, type DecisionValue } from './decisions.tsx';
import { isSourceOf } from './cards.tsx';

const DECIDE = 'messenger.decision.record';
const TASK = 'tasks.task.create';
const DISMISSED = 'messenger.extract.dismissed';
const DISMISSED_MAX = 500;

/** The chips this person hid on this device (kept next to the sync cache, like drafts). */
const dismissed = new WeakMap<SyncStore, { ids: Set<string>; ready: Promise<void>; listeners: Set<() => void> }>();
function dismissals(store: SyncStore) {
  let d = dismissed.get(store);
  if (!d) {
    const ids = new Set<string>();
    const listeners = new Set<() => void>();
    const ready = store.getLocal<string[]>(DISMISSED).then((xs) => {
      for (const x of xs ?? []) ids.add(x);
      for (const l of listeners) l();
    });
    d = { ids, ready, listeners };
    dismissed.set(store, d);
  }
  return d;
}

function useDismissed(store: SyncStore, id: string): [boolean, () => void] {
  const d = dismissals(store);
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    d.listeners.add(l);
    return () => void d.listeners.delete(l);
  }, [d]);
  return [
    d.ids.has(id),
    () => {
      d.ids.add(id);
      for (const l of d.listeners) l();
      void store.setLocal(DISMISSED, [...d.ids].slice(-DISMISSED_MAX));
    },
  ];
}

export interface ExtractChipProps {
  m: MessageEntity;
  relations: readonly ClientRelation[];
  /** The conversation is read-only (an archived channel): no chip. */
  readOnly?: boolean;
  /** The message's files: a voice message's transcript reads as its text (M4) — the server's extraction reads it too. */
  files?: readonly FileEntity[];
}

/** A message's words (M4): its text, then what its recordings say. */
export function wordsOf(body: string, files: readonly FileEntity[] = []): string {
  return [body.trim(), ...files.flatMap((f) => (f.data.mime.startsWith('audio/') && f.data.transcript?.trim() ? [f.data.transcript.trim()] : []))].filter(Boolean).join('\n\n');
}

/** The chip, or nothing: a message that reads like neither, a read-only conversation, a kind the person may not create,
 * a server without AI (what was already made from the message stays linked). */
export function ExtractChip({ m, relations, readOnly, files }: ExtractChipProps) {
  const me = useMe();
  const ai = useAiEnabled();
  const store = useStore();
  const words = useMemo(() => wordsOf(m.data.body, files), [m.data.body, files]);
  const guess = useMemo(() => (m.data.deleted || m.data.source === 'ai' ? null : looksLike(words)), [words, m.data.deleted, m.data.source]);
  const [hidden, hide] = useDismissed(store, m.id);
  const made = relations.filter(isSourceOf(m.id)).map((r) => r.fromId);
  if (!guess || readOnly) return null;
  if (made.length) return <Made ids={made} messageId={m.id} />;
  const may = me.commands.some((c) => c.name === (guess.kind === 'decision' ? DECIDE : TASK));
  if (!ai || hidden || !may) return null;
  return <Chip m={m} guess={guess} words={words} onDismiss={hide} />;
}

/** “✓ Recorded decision · D-4” / “✓ Created task · WEB-12” — a click opens it. */
function Made({ ids, messageId }: { ids: string[]; messageId: string }) {
  return (
    <div className="flex flex-wrap gap-2 px-4 pl-[56px]" data-testid="extract-made" data-message={messageId}>
      {ids.map((id) => (
        <MadeOne key={id} id={id} />
      ))}
    </div>
  );
}

function MadeOne({ id }: { id: string }) {
  const e = useEntity<{ key?: string }>(id);
  const host = useSlots();
  if (!e) return null;
  return (
    <button type="button" onClick={() => host.open(id)} className="inline-flex items-center gap-1.5 text-[12px] text-zinc-500 hover:text-zinc-900" data-testid="extract-made-item" data-kind={e.type === DECISION ? 'decision' : 'task'}>
      <Icon name="check" size={13} className="text-emerald-600" />
      {e.type === DECISION ? 'Recorded decision' : 'Created task'} · <span className="font-mono text-[11px]">{e.data.key}</span>
    </button>
  );
}

interface TaskValue {
  title: string;
  assigneeId: string;
  dueOn: string;
  projectId: string | null;
  /** The AI's note (“From Maria: “…””) goes into the description — off by default in a private conversation. */
  describe: boolean;
}

type Form = { state: 'loading' } | { state: 'ready'; plan: AiPlan | null; step: Record<string, unknown> | null; error: string | null; applying: boolean };

function Chip({ m, guess, words, onDismiss }: { m: MessageEntity; guess: LooksLike; words: string; onDismiss: () => void }) {
  const [open, setOpen] = useState(false);
  const isTask = guess.kind === 'task';
  return (
    <div className="relative px-4 pt-0.5 pb-1 pl-[56px]" data-testid="extract-chip" data-kind={guess.kind} data-message={m.id}>
      <span className="group/chip inline-flex h-6 items-center gap-1 rounded-full border border-dashed border-zinc-300 pr-1 pl-2 text-[12px] text-zinc-500 hover:border-copper-300 hover:bg-copper-50/60">
        <Icon name="ai" size={13} className="text-copper-500" />
        <span>{isTask ? 'Looks like a task' : 'Looks like a decision'}</span>
        <Icon name="arrowRight" size={12} className="text-zinc-300" />
        <button type="button" onClick={() => setOpen(true)} className="rounded-full px-1.5 font-medium text-copper-700 hover:bg-copper-100" data-testid="extract-chip-open">
          {isTask ? 'Create' : 'Record'}
        </button>
        <button type="button" onClick={onDismiss} title="Not now" aria-label="Dismiss the suggestion" className="rounded-full px-1 text-zinc-400 opacity-60 group-hover/chip:opacity-100 hover:text-zinc-800" data-testid="extract-chip-dismiss">
          <Icon name="x" size={12} />
        </button>
      </span>
      {open && <ExtractForm m={m} guess={guess} words={words} onClose={() => setOpen(false)} />}
    </div>
  );
}

function ExtractForm({ m, guess, words, onClose }: { m: MessageEntity; guess: LooksLike; words: string; onClose: () => void }) {
  const store = useStore();
  const me = useMe();
  const people = usePeople();
  const projects = useProjects();
  const undo = useUndoToast();
  const toasts = useToasts();
  const isTask = guess.kind === 'task';
  const command = isTask ? TASK : DECIDE;
  const [form, setForm] = useState<Form>({ state: 'loading' });
  const [decision, setDecision] = useState<DecisionValue>({ text: guess.title, decidedBy: m.data.authorName ? [] : [m.data.authorId], projectId: null });
  // a private conversation's words stay there unless the person copies them (mod-messenger «Размещение ≠ доступ»)
  const audience = useEntity<{ audience?: string[] | null }>(m.data.discussionId)?.data.audience;
  const open = audience === null || !!audience?.includes(AUDIENCE_MEMBERS);
  const [task, setTask] = useState<TaskValue>({ title: guess.title, assigneeId: me.account.id, dueOn: '', projectId: projects[0]?.id ?? null, describe: open });
  const box = useRef<HTMLFormElement>(null);

  // the server's extraction of this message: the step of this kind prefills the form
  useEffect(() => {
    const ac = new AbortController();
    aiPlan(store, '', { intent: 'extract', sources: [m.id] }, ac.signal).then(
      (plan) => {
        const step = plan.steps.find((s) => s.command === command)?.input ?? null;
        if (step && isTask) setTask((t) => ({ ...t, title: typeof step.title === 'string' ? step.title : t.title, assigneeId: typeof step.assigneeId === 'string' ? step.assigneeId : t.assigneeId, dueOn: typeof step.dueOn === 'string' ? step.dueOn : '', projectId: typeof step.projectId === 'string' ? step.projectId : t.projectId }));
        if (step && !isTask) setDecision((d) => ({ ...d, text: typeof step.text === 'string' ? step.text : d.text, decidedBy: Array.isArray(step.decidedBy) ? (step.decidedBy as string[]) : d.decidedBy }));
        setForm({ state: 'ready', plan, step, error: null, applying: false });
      },
      (e: unknown) => !ac.signal.aborted && setForm({ state: 'ready', plan: null, step: null, error: `The AI could not read it (${(e as Error).message}) — fill it in yourself.`, applying: false }),
    );
    return () => ac.abort();
  }, [store, m.id, command, isTask]);

  useEffect(() => {
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose();
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [onClose]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (form.state !== 'ready' || form.applying) return;
    const input: Record<string, unknown> = isTask
      ? {
          ...form.step,
          description: task.describe ? form.step?.description : undefined,
          id: crypto.randomUUID(),
          title: task.title.trim(),
          assigneeId: task.assigneeId || undefined,
          dueOn: task.dueOn || undefined,
          projectId: task.projectId ?? undefined,
          sourceMessageId: m.id,
        }
      : { ...form.step, id: crypto.randomUUID(), text: decision.text.trim(), decidedBy: decision.decidedBy, projectId: decision.projectId ?? undefined, sourceMessageId: m.id };
    for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
    if (!(isTask ? input.title : input.text)) return setForm({ ...form, error: isTask ? 'The task needs a title.' : 'Say what was decided.' });
    if (!isTask && !decision.decidedBy.length) return setForm({ ...form, error: 'Pick who decided.' });
    const label = isTask ? `Created task “${excerpt(String(input.title), 40)}”` : `Recorded decision “${excerpt(String(input.text), 40)}”`;
    setForm({ ...form, applying: true, error: null });
    try {
      if (form.plan) {
        // the AI's plan, as the person kept and edited it: one transaction attributed to the AI run (txId = runId)
        await aiApply(store, form.plan.runId, [{ command, input }]);
        undo?.show(form.plan.runId, label);
      } else {
        const h = store.runBatch([{ command, input }]);
        undo?.show(h.txId, label, h);
        await h;
      }
      onClose();
    } catch (err) {
      setForm({ ...form, applying: false, error: (err as Error).message });
      toasts?.show({ id: `extract:${m.id}`, text: `Not created: ${(err as Error).message}` });
    }
  };

  return (
    <form ref={box} onSubmit={(e) => void submit(e)} onKeyDown={(e) => e.key === 'Escape' && onClose()} className="absolute top-8 left-[56px] z-30 w-[360px] rounded-lg border border-zinc-200 bg-white p-3 text-[13px] shadow-xl" data-testid="extract-form" data-kind={guess.kind}>
      <div className="flex items-center gap-2 text-[13px] font-semibold">
        <Icon name={isTask ? 'tasks' : 'decision'} size={16} className="text-copper-600" />
        {isTask ? 'Create a task from this message' : 'Record the decision'}
        <span className="flex-1" />
        {form.state === 'ready' && form.plan && <AiSourceBadge source={form.plan.provider} model={form.plan.model} />}
      </div>
      <div className="mt-0.5 text-[11.5px] text-zinc-400" data-testid="extract-form-status">
        {(form.state === 'loading' || form.plan) && <Icon name="ai" size={12} />} {form.state === 'loading' ? 'Reading the message…' : form.plan ? 'Prefilled by AI — check it before you confirm' : 'Fill it in'}
      </div>
      <div className="mt-3">
        {isTask ? (
          <Fields>
            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500">Title</span>
              <textarea
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- the form opens to be filled
                autoFocus
                rows={2}
                value={task.title}
                maxLength={500}
                onChange={(e) => setTask({ ...task, title: e.target.value })}
                className="w-full resize-none rounded-md border border-zinc-200 px-2 py-1.5 outline-none focus:border-copper-400"
                data-testid="extract-task-title"
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] font-medium text-zinc-500">Assignee</span>
                <select value={task.assigneeId} onChange={(e) => setTask({ ...task, assigneeId: e.target.value })} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="extract-task-assignee">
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
                <input type="date" value={task.dueOn} min={localToday()} onChange={(e) => setTask({ ...task, dueOn: e.target.value })} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="extract-task-due" />
              </label>
            </div>
            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500">Project</span>
              <select value={task.projectId ?? ''} onChange={(e) => setTask({ ...task, projectId: e.target.value || null })} className="h-7 rounded-md border border-zinc-200 px-1.5 outline-none" data-testid="extract-task-project">
                <option value="">No project (private)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            {form.state === 'ready' && typeof form.step?.description === 'string' && (
              <label className="flex items-start gap-2 text-[12px] text-zinc-600">
                <input type="checkbox" checked={task.describe} onChange={(e) => setTask({ ...task, describe: e.target.checked })} className="mt-0.5" data-testid="extract-task-describe" />
                <span>
                  Copy into the description: <span className="text-zinc-400">{excerpt(form.step.description, 80)}</span>
                </span>
              </label>
            )}
          </Fields>
        ) : (
          <DecisionFields value={decision} onChange={setDecision} />
        )}
      </div>
      <div className="mt-2 rounded-md bg-zinc-50 px-2 py-1.5 text-[11.5px] text-zinc-500">
        <span className="font-medium">Source:</span> “{excerpt(words, 90)}”
      </div>
      {form.state === 'ready' && form.error && (
        <div className="mt-2 text-[12px] text-red-600" data-testid="extract-form-error">
          {form.error}
        </div>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-md px-2.5 py-1 text-[12.5px] hover:bg-zinc-100">
          Cancel
        </button>
        <button type="submit" disabled={form.state === 'loading' || (form.state === 'ready' && form.applying)} className="rounded-md bg-primary px-3 py-1 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50" data-testid="extract-confirm">
          {isTask ? 'Create' : 'Record'}
        </button>
      </div>
    </form>
  );
}

function Fields({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2">{children}</div>;
}
