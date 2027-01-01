/**
 * `t/KEY` — the task as a page (prototype views/TaskView.tsx; replaces L5b-1's compact panel). Crumbs (project ›
 * parents), status, the title edited in place, the ⋯ menu (Done, Duplicate, Save as template, Mark duplicate, Milestone,
 * Skip, Follow, Break down, Copy link, Trash); banners: in Trash (Restore), Blocked by, Duplicate of; properties (status,
 * assignee, priority, labels, When + time, Deadline, Repeat with its place in the series, my reminders, followers,
 * project, parent; in a development project — type, points, cycle, epic: `DevProps`, L5d); the description as markdown-lite with live `- [ ]` checkboxes; subtasks (added in place, dragged
 * into order, none on the third level); relations (Blocked by / Blocking / Related / Duplicates); Activity (query
 * `tasks.task.activity`); files. T1 (D19): the tabs Overview / Discussion (`t/KEY/discussion` — the core's discussion
 * bound to the task, ADR 0009), the Overview's latest messages, Linked context (a message dropped on the task), the Source
 * row (the message it was made from, M2) — `discussion.tsx`.
 *
 * Keys come from the module's screen (app.tsx): Esc — back, S A P L W D M R H B ⇧P — pickers on this task, ⌘↵ — done.
 * Old keys and ids resolve and the address is rewritten to the current key.
 */
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { Icon as Glyph, aiPlan, Attachments, EditConflict, hiddenKeys, useAiEnabled, useAiFocus, useModulePath, usePaneFocused, useSteadyCaret, useMe, useStore, useTextEdit, newId, type TextEdit } from '@koles/client';
import { localBreakdown } from '../domain/ai-local.ts';
import { descriptionBlocks, inlineMarkdown } from '../domain/checklist.ts';
import { describeRecurrence, nextOccurrence, parseRRule } from '../domain/recurrence.ts';
import { shortDay } from '../domain/screens.ts';
import { ancestorsOf, MAX_DEPTH, workDepth } from '../domain/tree.ts';
import type { DepType } from '../shared.ts';
import { say } from './actions.ts';
import { SortableRows, TaskRow, useList } from './list.tsx';
import { breakdownRequest, isClosed, workflowOf, type PickerKind, type Task } from './model.ts';
import { QuickAdd } from './quick-add.tsx';
import { DevProps, TYPE_LABEL } from './dev.tsx';
import { Avatar, cx, DeadlineChip, Floating, Icon, LabelPill, PickList, PRIORITY_NAMES, PriorityIcon, ProjectDot, StatusDefIcon, type PickItem } from './ui.tsx';
import { SourceMessage } from './from-message.tsx';
import { LinkedContext, ObjectDiscussion, ObjectTabs, RecentMessages, useMessageDrop } from './discussion.tsx';

export type TaskTab = 'overview' | 'discussion';

/** A task by key, old key or id from the local store; undefined while unknown. */
export function findTask(tasks: ReadonlyArray<Task>, ref: string): Task | undefined {
  const k = ref.toUpperCase();
  return tasks.find((t) => t.key === k) ?? tasks.find((t) => t.id === ref) ?? tasks.find((t) => t.aliases.includes(k));
}

interface TrashItem {
  id: string;
  key: string;
  title: string;
  projectId: string | null;
  deletedAt: string;
  daysLeft: number;
  subtasks: number;
  /** the subtasks that went to Trash with it */
  with?: Array<{ id: string; key: string; title: string }>;
}

export function TaskView({ keyRef, tab = 'overview', onResolved, onBack }: { keyRef: string; tab?: TaskTab; onResolved: (key: string) => void; onBack: () => void }) {
  const ctx = useList();
  const { data } = ctx;
  const store = useStore();
  const task = findTask(data.tasks, keyRef);
  /** in Trash: the root that went there, and — for a subtask that went with it — which one this page is */
  const [remote, setRemote] = useState<{ state: 'looking' | 'missing' } | { state: 'trash'; item: TrashItem; sub?: { id: string; key: string; title: string } } | null>(null);
  // the address names an old key or an id: rewrite it to the current key (links never break)
  useEffect(() => {
    if (task?.key && task.key !== keyRef.toUpperCase()) onResolved(task.key);
  }, [task?.key, keyRef, onResolved]);
  // not in the local store: the server may know the key (not synced yet), or the task is in Trash
  useEffect(() => {
    if (task) {
      // eslint-disable-next-line react/set-state-in-effect -- found locally
      setRemote(null);
      return undefined;
    }
    const ac = new AbortController();
    setRemote({ state: 'looking' });
    const look = async () => {
      try {
        if (/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(keyRef)) {
          const r = await store.http<{ result: { id: string; key: string } | null }>('POST', '/v1/queries/tasks.task.byKey', { input: { key: keyRef } }, { signal: ac.signal });
          if (r.result) return; // it is on its way with the sync
        }
        const trash = await store.http<{ result: TrashItem[] }>('POST', '/v1/queries/tasks.task.trash', { input: {} }, { signal: ac.signal });
        const k = keyRef.toUpperCase();
        const hit = trash.result.find((x) => x.key === k || x.id === keyRef);
        const parent = hit ? undefined : trash.result.find((x) => x.with?.some((w) => w.key === k || w.id === keyRef));
        const sub = parent?.with?.find((w) => w.key === k || w.id === keyRef);
        setRemote(hit ? { state: 'trash', item: hit } : parent && sub ? { state: 'trash', item: parent, sub } : { state: 'missing' });
      } catch {
        if (!ac.signal.aborted) setRemote({ state: 'missing' });
      }
    };
    const t = setTimeout(() => void look(), 150);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [task, keyRef, store]);
  useAiFocus([task?.id]);
  useEffect(() => {
    if (task) ctx.setCursor(task.id);
    // eslint-disable-next-line react/exhaustive-deps -- only when another task opens
  }, [task?.id]);

  if (!task) {
    if (remote?.state === 'trash') {
      const it = remote.item;
      const sub = remote.sub;
      const p = it.projectId ? data.projectById.get(it.projectId) : undefined;
      return (
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="task-page" data-key={sub?.key ?? it.key} data-trashed>
          <div className="flex h-12 items-center gap-1.5 border-b border-zinc-200 px-4 text-[12.5px] text-zinc-500">
            <BackButton onBack={onBack} />
            <ProjectDot p={p} size={9} /> {p?.name ?? 'No project'} <Icon.chevron size={11} />
            {sub && (
              <>
                <span className="font-mono text-[11.5px]">{it.key}</span> <span className="max-w-56 truncate">{it.title}</span> <Icon.chevron size={11} />
              </>
            )}
            <span className="font-mono text-[11.5px]">{sub?.key ?? it.key}</span>
          </div>
          <div className="flex items-center gap-2 border-b border-red-100 bg-red-50 px-4 py-2 text-[12.5px] text-red-800" data-testid="deleted-banner">
            <Icon.trash size={13} />
            {sub ? (
              <span>
                In Trash with its parent <span className="font-mono">{it.key}</span> “{it.title}” — restoring the parent brings it back. It goes for good in {it.daysLeft} day{it.daysLeft === 1 ? '' : 's'}.
              </span>
            ) : (
              <span>
                In Trash — it goes for good in {it.daysLeft} day{it.daysLeft === 1 ? '' : 's'}
                {it.subtasks ? ` with its ${it.subtasks} subtask${it.subtasks === 1 ? '' : 's'}` : ''}.
              </span>
            )}
            <span className="flex-1" />
            <button type="button" data-testid="task-restore" onClick={() => ctx.actions.restore(it.id, it.key)} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-red-200 bg-white px-2 py-0.5 text-red-800 hover:bg-red-100">
              <Icon.restore size={12} /> {sub ? `Restore ${it.key}` : 'Restore'}
            </button>
          </div>
          <div className="mx-auto max-w-3xl px-6 py-5">
            <h1 className="text-[18px] font-semibold text-zinc-400 line-through" data-testid="task-page-title">
              {sub?.title ?? it.title}
            </h1>
          </div>
        </div>
      );
    }
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-center text-[13px] text-zinc-500" data-testid="task-page-missing">
        {remote?.state === 'looking' || !remote ? 'Loading…' : `No task ${keyRef} here — it may have been deleted for good, or you may not have access to it.`}
      </div>
    );
  }
  return <FullView key={task.id} task={task} tab={tab} onBack={onBack} />;
}

const BackButton = ({ onBack }: { onBack: () => void }) => (
  <button type="button" onClick={onBack} className="rounded px-1 hover:bg-zinc-100" aria-label="Back to the list" title="Back (Esc)" data-testid="task-back">
    <Glyph name="arrowLeft" size={15} />
  </button>
);

function FullView({ task, tab, onBack }: { task: Task; tab: TaskTab; onBack: () => void }) {
  const ctx = useList();
  const me = useMe();
  const { data } = ctx;
  const activity = useActivity(task);
  const path = useModulePath();
  const project = task.projectId ? data.projectById.get(task.projectId) : undefined;
  const wf = workflowOf(project);
  const st = wf.find((s) => s.id === task.statusId) ?? wf.find((s) => s.category === task.category) ?? wf[0]!;
  const crumbs = ancestorsOf(data.byId, task);
  const blockers = data.blockers.get(task.id) ?? [];
  const dupOf = task.deps.filter((d) => d.type === 'duplicate').map((d) => data.byId.get(d.taskId)).filter((x): x is Task => !!x);
  const open = (t: Task) => ctx.openTask(t);
  const setTab = (t: TaskTab) => path.navigate(`t/${task.key || task.id}${t === 'discussion' ? '/discussion' : ''}`);
  // a message dropped on the task's header (either tab) or on its Linked context links it as context (D39)
  const drop = useMessageDrop((m) => ctx.actions.linkMessage(task.id, m.id));
  const link = (x: Task) => (
    <button type="button" key={x.id} onClick={() => open(x)} className="font-medium underline-offset-2 hover:underline" data-link={x.key}>
      {x.key}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="task-page" data-key={task.key}>
      <div {...drop.props} className={cx('shrink-0 border-b border-zinc-200 px-4 pt-2.5 pb-2', drop.over && 'bg-copper-50/60 ring-2 ring-copper-300 ring-inset')} data-testid="task-header" data-over={drop.over || undefined}>
        <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-zinc-500" data-testid="task-crumbs">
          <BackButton onBack={onBack} />
          {project ? (
            <button type="button" onClick={() => path.navigate(`p/${project.key}/list`)} className="inline-flex items-center gap-1.5 hover:text-zinc-900 hover:underline">
              <ProjectDot p={project} size={9} /> {project.name}
            </button>
          ) : (
            <span className="inline-flex items-center gap-1" title="No project: only its creator and assignee see it">
              <Icon.lock size={11} /> No project · private
            </span>
          )}
          {crumbs.map((c) => (
            <span key={c.id} className="inline-flex min-w-0 items-center gap-1.5">
              <Icon.chevron size={11} className="text-zinc-300" />
              <button type="button" onClick={() => open(c)} className="max-w-56 truncate hover:text-zinc-900 hover:underline" title={c.title} data-crumb={c.key}>
                <span className="font-mono text-[11.5px]">{c.key}</span> {c.title}
              </button>
            </span>
          ))}
          <Icon.chevron size={11} className="text-zinc-300" />
          <span className="font-mono text-[11.5px]" data-testid="task-page-key">
            {task.key || '…'}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <button type="button" onClick={(e) => ctx.openPicker('status', [task.id], e.currentTarget)} className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-zinc-100" aria-label={`Status: ${st.name}`} data-testid="task-page-status">
            <StatusDefIcon def={st} wf={wf} size={18} />
          </button>
          <InlineTitle key={task.id} task={task} />
          <button type="button" onClick={(e) => ctx.openPicker('status', [task.id], e.currentTarget)} className="shrink-0 rounded-md border border-zinc-200 px-2 py-0.5 text-[12px] text-zinc-600 hover:bg-zinc-50" data-testid="task-status-name">
            {st.name}
          </button>
          <TaskMenu task={task} />
        </div>
        <ObjectTabs subjectId={task.id} tab={tab} label="Discussion" onTab={setTab} />
      </div>
      {blockers.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-red-100 bg-red-50/70 px-4 py-1.5 text-[12.5px] text-red-700" data-testid="blocked-banner">
          <Icon.ban size={12} /> Blocked by {blockers.map((b, i) => [i ? ', ' : '', link(b)])}
          <span className="text-red-500/80">— {blockers.map((b) => b.title).join(', ')}</span>
        </div>
      )}
      {dupOf.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-4 py-1.5 text-[12.5px] text-zinc-600" data-testid="duplicate-banner">
          <Icon.merge size={12} /> Duplicate of {dupOf.map((b, i) => [i ? ', ' : '', link(b)])} — its followers moved there.
        </div>
      )}
      {tab === 'discussion' ? (
        <ObjectDiscussion subjectId={task.id} what="task" placeholder={`Message about ${task.key || 'this task'}`} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto grid max-w-[1080px] gap-6 px-5 py-4 lg:grid-cols-[minmax(0,1fr)_290px]">
            <aside className="lg:order-2">
              <Props task={task} activity={activity.list} />
            </aside>
            <div className="min-w-0 lg:order-1">
              {/* K6: a description withheld by the server (made personal / restricted by an admin) — no heading, no editor that would overwrite it */}
              {!hiddenKeys(task).includes('description') && (
                <>
                  <h3 className="text-[12px] font-semibold text-zinc-500">Description</h3>
                  <Description key={task.id} task={task} />
                </>
              )}
              <Subtasks task={task} />
              <Relations task={task} />
              <LinkedContext linked={task.linked ?? []} onLink={(id) => ctx.actions.linkMessage(task.id, id)} onUnlink={(id) => ctx.actions.unlinkMessage(task.id, id)} />
              <RecentMessages subjectId={task.id} onOpen={() => setTab('discussion')} />
              {!me.demo && (
                <section className="mt-6">
                  <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-zinc-500">
                    <Icon.paperclip size={12} /> Files
                  </h3>
                  <Attachments entityId={task.id} />
                </section>
              )}
              <Activity activity={activity} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ title */

function InlineTitle({ task }: { task: Task }) {
  const ctx = useList();
  const edit = useTextEdit({ id: task.id, field: 'title', now: task.title, tidy: (x) => x.trim() || task.title, save: (x, version) => ctx.actions.rename(task.id, x, version) });
  const renaming = ctx.renaming === task.id;
  const closed = isClosed(task.category);
  if (renaming || edit.text !== null) return <TitleInput edit={edit} title={task.title} renaming={renaming} onDone={() => ctx.setRenaming(null)} />;
  return (
    <h1
      data-testid="task-page-title"
      title="Click to rename (E)"
      onClick={() => ctx.setRenaming(task.id)}
      className={cx('-mx-1 min-w-0 flex-1 cursor-text truncate rounded-md px-1 text-[18px] font-semibold hover:bg-zinc-50', closed && 'text-zinc-400 line-through')}
    >
      {task.milestone && <span className="mr-2 inline-block size-2.5 rotate-45 rounded-[2px] bg-red-500 align-middle" title="Milestone" data-testid="task-milestone" />}
      {task.title}
    </h1>
  );
}

function TitleInput({ edit, title, renaming, onDone }: { edit: TextEdit; title: string; renaming: boolean; onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const text = edit.text ?? title;
  const typed = useSteadyCaret(input, text);
  const { open } = edit;
  const opening = useEffectEvent(open);
  useEffect(() => {
    if (!renaming) return;
    opening();
    input.current?.focus();
  }, [renaming]);
  return (
    <div className="min-w-0 flex-1">
      <input
        ref={input}
        value={text}
        data-testid="task-page-title-input"
        aria-label="Title"
        onChange={(e) => {
          typed();
          edit.change(e.target.value);
        }}
        onBlur={() => {
          edit.commit();
          onDone();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            edit.cancel();
            onDone();
          }
        }}
        className="w-full rounded-md border border-copper-300 px-2 py-0.5 text-[18px] font-semibold outline-none"
      />
      <EditConflict edit={edit} what="title" onChosen={onDone} />
    </div>
  );
}

/* ------------------------------------------------------------------ ⋯ menu */

function TaskMenu({ task }: { task: Task }) {
  const ctx = useList();
  const { data, actions } = ctx;
  const ai = useAiEnabled();
  const path = useModulePath();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [mode, setMode] = useState<'menu' | 'dup' | 'tpl'>('menu');
  const [tplName, setTplName] = useState(task.title);
  const following = task.watcherIds.includes(data.me);
  const next = data.tasks.some((t) => t.repeatOf === task.id);
  const close = () => {
    setAnchor(null);
    setMode('menu');
  };
  const item = (label: string, icon: ReactNode, run: () => void, test: string, opts: { danger?: boolean; keep?: boolean; hint?: string } = {}) => (
    <button
      type="button"
      key={test}
      data-menu={test}
      onClick={() => {
        if (!opts.keep) close();
        run();
      }}
      className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-zinc-100', opts.danger && 'text-red-600')}
    >
      <span className={opts.danger ? '' : 'text-zinc-400'}>{icon}</span>
      <span className="flex-1">{label}</span>
      {opts.hint && <span className="text-[11px] text-zinc-400">{opts.hint}</span>}
    </button>
  );
  return (
    <>
      <button type="button" onClick={(e) => setAnchor(anchor ? null : e.currentTarget)} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Task menu" data-testid="task-menu">
        <Icon.more size={16} />
      </button>
      {anchor && (
        <Floating anchor={anchor} onClose={close} width={mode === 'menu' ? 240 : 320} testId="task-menu-popover">
          {mode === 'menu' && (
            <>
              {item(isClosed(task.category) ? 'Reopen' : 'Mark done', <Icon.check size={13} />, () => actions.toggleDone([task.id]), 'done', { hint: '⌘↵' })}
              {item('Duplicate', <Icon.copy size={13} />, () => actions.duplicate(task.id, (key) => path.navigate(`t/${key}`)), 'duplicate')}
              {item('Save as template…', <Icon.stack size={13} />, () => setMode('tpl'), 'template', { keep: true })}
              {item('Mark as duplicate of…', <Icon.merge size={13} />, () => setMode('dup'), 'mark-duplicate', { keep: true })}
              {item(task.milestone ? 'Not a milestone' : 'Mark as milestone', <Icon.diamond size={13} />, () => actions.milestone(task.id, !task.milestone), 'milestone')}
              {task.recurrence && !next && item('Skip this occurrence', <Icon.skip size={13} />, () => actions.skip(task.id), 'skip')}
              {data.people.length > 1 && item(following ? 'Unfollow' : 'Follow', following ? <Icon.bellOff size={13} /> : <Icon.bell size={13} />, () => actions.follow(task.id, !following), 'follow')}
              {ai && item('Break down', <Icon.sparkles size={13} />, () => breakdownRequest.set((r) => ({ taskId: task.id, n: (r?.n ?? 0) + 1 })), 'breakdown')}
              {item('Copy link', <Icon.link size={13} />, () => copyLink(`${location.origin}${path.href(`t/${task.key}`)}`, task.key), 'copy-link')}
              <div className="my-1 h-px bg-zinc-100" />
              {item('Move to Trash', <Icon.trash size={13} />, () => actions.trash([task.id]), 'trash', { danger: true, hint: '⌫' })}
            </>
          )}
          {mode === 'dup' && <TaskSearch exclude={[task.id]} placeholder="Duplicate of which task?" onPick={(id) => (close(), actions.markDuplicate(task.id, id))} testId="duplicate-search" />}
          {mode === 'tpl' && (
            <div className="space-y-2 p-1.5 text-[12.5px]">
              <div className="font-medium">Save as template</div>
              <p className="text-[11.5px] text-zinc-500">Title, description, priority, labels, project and the {data.children.get(task.id)?.length ?? 0} subtasks are copied. Dates and people aren’t.</p>
              <input
                autoFocus
                value={tplName}
                onChange={(e) => setTplName(e.target.value)}
                data-testid="template-name"
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && tplName.trim()) {
                    actions.saveTemplate(task.id, tplName.trim());
                    close();
                  }
                }}
                className="h-7 w-full rounded-md border border-zinc-200 px-2 outline-none focus:border-copper-300"
              />
              <button type="button" disabled={!tplName.trim()} onClick={() => (actions.saveTemplate(task.id, tplName.trim()), close())} data-testid="template-save" className="rounded-md bg-primary px-2.5 py-1 font-medium text-on-primary disabled:opacity-50">
                Save template
              </button>
            </div>
          )}
        </Floating>
      )}
    </>
  );
}

export function copyLink(url: string, key: string) {
  void navigator.clipboard?.writeText(url).catch(() => undefined);
  say(`Link to ${key} copied`);
}

/** Find a task by title or key (relations, Mark duplicate). */
function TaskSearch({ exclude, placeholder, onPick, testId }: { exclude: string[]; placeholder: string; onPick: (id: string) => void; testId: string }) {
  const { data } = useList();
  const ex = new Set(exclude);
  const items: PickItem[] = data.tasks
    .filter((t) => !ex.has(t.id))
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 300)
    .map((t) => ({ key: t.id, label: t.title, sub: t.key, icon: <StatusDefIcon def={{ id: t.statusId, category: t.category }} wf={workflowOf(t.projectId ? data.projectById.get(t.projectId) : undefined)} size={13} /> }));
  return <PickList testId={testId} placeholder={placeholder} items={items} onPick={onPick} empty="No such task you can see" />;
}

/* ------------------------------------------------------------------ properties */

const none = (text: string) => <span className="text-zinc-400">{text}</span>;
const row = (label: string, icon: ReactNode, body: ReactNode, test: string) => (
  <div className="grid grid-cols-[96px_minmax(0,1fr)] items-start gap-2 py-1" data-prop={test}>
    <span className="inline-flex items-center gap-1.5 pt-1 text-[12px] text-zinc-500">
      {icon} {label}
    </span>
    <div className="min-w-0 text-[13px]">{body}</div>
  </div>
);
/** A reminder's moment; “—” when it is withheld (K6) or not an instant. */
const fmt = (iso: string) => (Number.isNaN(Date.parse(iso)) ? '—' : new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));

function Props({ task, activity }: { task: Task; activity: ActivityItem[] | null }) {
  const ctx = useList();
  const { data, actions } = ctx;
  const project = task.projectId ? data.projectById.get(task.projectId) : undefined;
  const parent = task.parentId ? data.byId.get(task.parentId) : undefined;
  const labels = task.labelIds.map((id) => data.labelById.get(id)).filter((l) => !!l);
  const rule = parseRRule(task.recurrence, task.recurFromCompletion);
  const prev = task.repeatOf ? data.byId.get(task.repeatOf) : undefined;
  const next = data.tasks.find((t) => t.repeatOf === task.id);
  const upcoming = rule && !next ? nextOccurrence(task, data.today) : null;
  const reminders = data.reminders.filter((r) => r.taskId === task.id).toSorted((a, b) => a.remindAt.localeCompare(b.remindAt));
  const following = task.watcherIds.includes(data.me);
  const solo = data.people.length <= 1;
  const pick = (kind: PickerKind) => (e: { currentTarget: HTMLElement }) => ctx.openPicker(kind, [task.id], e.currentTarget);
  const btn = (kind: PickerKind, body: ReactNode, hint: string) => (
    <button type="button" onClick={pick(kind)} data-testid={`prop-${kind}`} title={`Change (${hint})`} className="-mx-1 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-zinc-100">
      {body}
    </button>
  );
  const wf = workflowOf(project);
  const st = wf.find((s) => s.id === task.statusId) ?? wf.find((s) => s.category === task.category) ?? wf[0]!;
  return (
    <div className="rounded-lg border border-zinc-200 px-3 py-1.5" data-testid="task-props">
      {row('Status', <Icon.check size={12} />, btn('status', <><StatusDefIcon def={st} wf={wf} size={13} /> {st.name}</>, 'S'), 'status')}
      {!solo && row('Assignee', <Icon.user size={12} />, btn('assignee', task.assigneeId ? <><Avatar id={task.assigneeId} name={data.personName(task.assigneeId)} size={18} /> {data.personName(task.assigneeId)}{task.assigneeId === data.me && ' (you)'}</> : none('No assignee'), 'A'), 'assignee')}
      <DevProps task={task} activity={activity} />
      {row('Priority', <Icon.flag size={12} />, btn('priority', task.priority ? <><PriorityIcon p={task.priority} /> {PRIORITY_NAMES[task.priority]}</> : none('No priority'), 'P'), 'priority')}
      {row(
        'Labels',
        <Icon.tag size={12} />,
        <span className="flex flex-wrap items-center gap-1">
          {labels.map((l) => (
            <span key={l.id} className="group/l inline-flex items-center">
              <LabelPill label={l} />
              <button type="button" onClick={() => actions.toggleLabel([task.id], l.id)} className="ml-0.5 hidden text-zinc-400 group-hover/l:inline hover:text-zinc-900" aria-label={`Remove label ${l.name}`}>
                <Icon.x size={9} />
              </button>
            </span>
          ))}
          {btn('labels', <span className="text-[12px] text-zinc-400">{labels.length ? '+' : '+ Add label'}</span>, 'L')}
        </span>,
        'labels',
      )}
      {row('When', <Icon.calendar size={12} />, btn('when', task.startOn ? <span className="text-zinc-700">{shortDay(task.startOn, data.today)}{task.startTime ? ` · ${task.startTime}` : ''}</span> : none('Someday'), 'W'), 'when')}
      {row('Deadline', <Icon.flag size={12} />, btn('deadline', task.dueOn ? <><DeadlineChip task={task} today={data.today} /> <span className="text-[11.5px] text-zinc-400">{shortDay(task.dueOn, data.today)}</span></> : none('No deadline'), 'D'), 'deadline')}
      {row(
        'Repeat',
        <Icon.repeat size={12} />,
        <>
          {btn('repeat', rule ? <span className="text-zinc-700">{describeRecurrence(rule)}</span> : none('Doesn’t repeat'), 'R')}
          {rule && (
            <div className="mt-0.5 text-[11.5px] text-zinc-400" data-testid="series">
              #{task.occurrence ?? 1} in the series
              {prev && (
                <>
                  {' '}
                  · prev{' '}
                  <button type="button" className="font-mono hover:underline" onClick={() => ctx.openTask(prev)} data-testid="series-prev">
                    {prev.key}
                  </button>
                </>
              )}
              {next ? (
                <>
                  {' '}
                  · next{' '}
                  <button type="button" className="font-mono hover:underline" onClick={() => ctx.openTask(next)} data-testid="series-next">
                    {next.key}
                  </button>
                </>
              ) : upcoming ? (
                ` · next ${shortDay((upcoming.startOn ?? upcoming.dueOn)!, data.today)} when this one is done`
              ) : (
                ' · the last one'
              )}
            </div>
          )}
        </>,
        'repeat',
      )}
      {row(
        'Remind me',
        <Icon.bell size={12} />,
        <span className="flex flex-wrap items-center gap-1" data-testid="task-reminders">
          {reminders.map((r) => (
            <span key={r.id} className={cx('inline-flex h-5 items-center gap-1 rounded-full border border-zinc-200 px-1.5 text-[11.5px]', r.firedAt ? 'text-zinc-400 line-through' : 'text-zinc-600')} data-reminder={r.id}>
              {fmt(r.remindAt)}
              <button type="button" onClick={() => actions.unremind(r.id)} aria-label="Remove the reminder" className="text-zinc-400 hover:text-zinc-900">
                <Icon.x size={9} />
              </button>
            </span>
          ))}
          {btn('remind', <span className="text-[12px] text-zinc-400">+ Add</span>, 'H')}
        </span>,
        'reminders',
      )}
      {!solo &&
        row(
          'Followers',
          <Icon.users size={12} />,
          <span className="flex items-center gap-1.5 pt-0.5">
            <span className="flex -space-x-1" data-testid="followers">
              {task.watcherIds.slice(0, 6).map((f) => (
                <span key={f} className="rounded-full ring-2 ring-white">
                  <Avatar id={f} name={data.personName(f)} size={18} />
                </span>
              ))}
            </span>
            <button type="button" data-testid="toggle-follow" onClick={() => actions.follow(task.id, !following)} className="inline-flex items-center gap-1 rounded px-1 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900">
              {following ? <Icon.bellOff size={11} /> : <Icon.bell size={11} />} {following ? 'Unfollow' : 'Follow'}
            </button>
          </span>,
          'followers',
        )}
      {row(
        'Project',
        <Icon.folder size={12} />,
        parent ? (
          <span className="pt-0.5 text-[12.5px] text-zinc-500" title="A subtask lives in its parent’s project — move the top-level task">
            <ProjectDot p={project} size={8} /> {project?.name ?? 'No project'} · with its parent
          </span>
        ) : (
          btn('project', <><ProjectDot p={project} size={9} /> {project?.name ?? 'No project · private'}</>, 'M')
        ),
        'project',
      )}
      {row('Parent', <Icon.tree size={12} />, btn('parent', parent ? <span className="truncate text-zinc-700"><span className="font-mono text-[11px] text-zinc-400">{parent.key}</span> {parent.title}</span> : none('Top level'), '⇧P'), 'parent')}
      {task.sourceMessageId && row('Source', <Icon.chat size={12} />, <SourceMessage messageId={task.sourceMessageId} />, 'source')}
      {row('Blocked by', <Icon.ban size={12} />, btn('dependency', (data.blockers.get(task.id) ?? []).length ? <span className="text-zinc-700">{(data.blockers.get(task.id) ?? []).map((b) => b.key).join(', ')}</span> : none('Nothing'), 'B'), 'dependency')}
      {row(
        'Created',
        <Icon.history size={12} />,
        <span className="pt-0.5 text-[12px] text-zinc-500">
          {Number.isNaN(Date.parse(task.createdAt)) ? '—' : new Date(task.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })} · {task.createdBy === data.me ? 'you' : data.personName(task.createdBy)}
          {task.source !== 'ui' && task.source !== 'api' && <span className="ml-1 rounded bg-zinc-100 px-1 text-[10.5px]">via {task.source === 'ai' ? 'Koles AI' : task.source === 'event' ? 'a request' : task.source}</span>}
        </span>,
        'created',
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ description with live checkboxes */

function Description({ task }: { task: Task }) {
  const { actions } = useList();
  const edit = useTextEdit({ id: task.id, field: 'description', now: task.description, tidy: (x) => x.replace(/\s+$/, ''), save: (x, version) => actions.describe(task.id, x, version) });
  const ta = useRef<HTMLTextAreaElement>(null);
  const typed = useSteadyCaret(ta, edit.text);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.max(96, el.scrollHeight)}px`;
  }, [edit.text]);
  if (edit.text !== null)
    return (
      <>
        <textarea
          ref={ta}
          autoFocus={edit.opened}
          data-testid="task-description-input"
          aria-label="Description"
          value={edit.text}
          onChange={(e) => {
            typed();
            edit.change(e.target.value);
          }}
          onBlur={() => edit.commit()}
          placeholder="Write anything. “- [ ] item” makes a checkbox."
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') edit.cancel();
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) edit.commit();
          }}
          className="mt-1 w-full resize-none rounded-md border border-copper-300 px-2 py-1.5 text-[13.5px] leading-relaxed outline-none"
        />
        <EditConflict edit={edit} />
      </>
    );
  const blocks = descriptionBlocks(task.description);
  const checks = blocks.filter((b) => b.kind === 'check');
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="task-description"
      title="Click to edit"
      onClick={edit.open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) {
          e.stopPropagation();
          edit.open();
        }
      }}
      className="-mx-2 mt-1 cursor-text rounded-md px-2 py-1 text-[13.5px] leading-relaxed hover:bg-zinc-50"
    >
      {!task.description.trim() && <span className="text-[13px] text-zinc-400">Add a description… “- [ ] item” makes a checkbox.</span>}
      {blocks.map((b, k) =>
        b.kind === 'text' ? (
          b.text.trim() ? (
            <div key={k} className="whitespace-pre-wrap text-zinc-700">
              {inlineMarkdown(b.text).map((x, i) =>
                x.kind === 'bold' ? <strong key={i}>{x.text}</strong> : x.kind === 'italic' ? <em key={i}>{x.text}</em> : x.kind === 'code' ? <code key={i} className="rounded bg-zinc-100 px-1 text-[12.5px]">{x.text}</code> : x.kind === 'link' ? <a key={i} href={x.href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-copper-600 hover:underline">{x.text}</a> : <span key={i}>{x.text}</span>,
              )}
            </div>
          ) : null
        ) : (
          <label key={k} className="flex w-fit items-center gap-2 py-0.5" onClick={(e) => e.stopPropagation()} data-desc-check={b.line} data-done={b.done || undefined}>
            <input type="checkbox" checked={b.done} onChange={() => actions.check(task.id, b, !b.done)} className="size-3.5 accent-copper-600" />
            <span className={cx(b.done && 'text-zinc-400 line-through')}>{b.text}</span>
          </label>
        ),
      )}
      {checks.length > 0 && (
        <div className="mt-1 text-[11px] text-zinc-400" data-testid="checklist-progress">
          {checks.filter((c) => c.kind === 'check' && c.done).length}/{checks.length} checked — a checklist in the text, not tasks. Need an owner or a date? Make it a subtask.
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ subtasks + break down */

interface BreakDraft {
  source: 'local' | 'ai';
  runId?: string;
  items: Array<{ title: string; on: boolean; step?: { command: string; input: Record<string, unknown> } }>;
  busy?: boolean;
  note?: string;
}

function Subtasks({ task }: { task: Task }) {
  const { data, actions } = useList();
  const store = useStore();
  const ai = useAiEnabled();
  const kids = data.children.get(task.id) ?? [];
  const done = kids.filter((k) => k.category === 'done').length;
  const depthOk = workDepth(data.byId, task) + (task.type === 'epic' ? 0 : 1) <= MAX_DEPTH;
  const [draft, setDraft] = useState<BreakDraft | null>(null);
  const ac = useRef<AbortController | null>(null);
  useEffect(() => () => ac.current?.abort(), []);

  const run = () => {
    if (!depthOk) return say('Three levels is the limit — this task can’t have subtasks.');
    const local = localBreakdown(task, kids.map((k) => k.title));
    if (local.length) return setDraft({ source: 'local', items: local.map((title) => ({ title, on: true })), note: 'from the description' });
    ac.current?.abort();
    const c = new AbortController();
    ac.current = c;
    setDraft({ source: 'ai', items: [], busy: true });
    aiPlan(store, task.title, { intent: 'breakdown', focus: [task.id] }, c.signal)
      .then((plan) => {
        const steps = plan.steps.filter((s) => s.command === 'tasks.task.create' && typeof s.input.title === 'string');
        setDraft({ source: 'ai', runId: plan.runId, items: steps.map((s) => ({ title: s.input.title as string, on: true, step: s })), note: steps.length ? undefined : plan.message });
      })
      .catch((e: unknown) => !c.signal.aborted && setDraft({ source: 'ai', items: [], note: `AI unavailable: ${(e as Error).message}` }));
  };
  const req = breakdownRequest.use();
  const focused = usePaneFocused(); // the task open in two panes breaks down once, in the focused one
  useEffect(() => {
    if (req?.taskId !== task.id || !focused) return;
    breakdownRequest.set(null);
    run();
    // eslint-disable-next-line react/exhaustive-deps -- an outside request (the palette, the ⋯ menu)
  }, [req]);

  const accept = () => {
    if (!draft) return;
    const chosen = draft.items.filter((x) => x.on && x.title.trim());
    if (!chosen.length) return;
    const label = `Added ${chosen.length} subtask${chosen.length === 1 ? '' : 's'} to ${task.key}`;
    if (draft.source === 'ai' && draft.runId) {
      const steps = chosen.map((x) => {
        const { projectId: _p, ...rest } = x.step!.input;
        return { command: 'tasks.task.create', input: { ...rest, id: newId(), title: x.title.trim(), parentId: task.id } };
      });
      void actions.applyAi(draft.runId, steps, label);
    } else actions.addSubtasks(task.id, chosen.map((x) => x.title.trim()));
    setDraft(null);
  };

  return (
    <section className="mt-6" data-testid="subtasks">
      <h3 className="flex items-center gap-2 text-[12px] font-semibold text-zinc-500">
        <Icon.tree size={12} /> Subtasks
        {kids.length > 0 && (
          <>
            <span className="font-normal text-zinc-400 tabular-nums" data-testid="subtasks-progress">
              {done}/{kids.length}
            </span>
            <span className="h-1 w-24 overflow-hidden rounded-full bg-zinc-100">
              <span className="block h-full bg-emerald-500" style={{ width: `${(done / kids.length) * 100}%` }} />
            </span>
          </>
        )}
        <span className="flex-1" />
        {ai && depthOk && !draft && (
          <button type="button" onClick={run} data-testid="breakdown" className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] font-normal text-copper-600 hover:bg-copper-50">
            <Icon.sparkles size={12} /> Break down
          </button>
        )}
      </h3>
      {kids.length > 0 && (
        <div className="mt-1 overflow-hidden rounded-md border border-zinc-200" data-testid="task-page-subtasks">
          <SortableRows listId={`sub:${task.id}`} tasks={kids} render={(k, drag) => <TaskRow key={k.id} task={k} drag={drag} />} />
        </div>
      )}
      {draft && (
        <div className="mt-2 rounded-md border border-copper-200 bg-copper-50/60 p-2" data-testid="breakdown-draft" data-source={draft.source}>
          <div className="flex items-center gap-2 text-[12px] text-zinc-600">
            <Icon.sparkles size={12} className="text-copper-500" /> Suggested subtasks — pick the ones to add
            <span className="rounded bg-white px-1 text-[10.5px] text-copper-700">{draft.source === 'ai' ? 'AI' : 'from the description'}</span>
            {draft.busy && <span className="text-zinc-400">asking AI…</span>}
            {draft.note && draft.source === 'ai' && <span className="truncate text-zinc-400">{draft.note}</span>}
            <span className="flex-1" />
            <button type="button" onClick={() => (ac.current?.abort(), setDraft(null))} className="rounded p-0.5 text-zinc-400 hover:text-zinc-900" aria-label="Discard">
              <Icon.x size={12} />
            </button>
          </div>
          <ul className="mt-1">
            {draft.items.map((it, i) => (
              <li key={i} className="flex items-center gap-2" data-breakdown-item={i}>
                <input type="checkbox" checked={it.on} onChange={() => setDraft({ ...draft, items: draft.items.map((x, j) => (j === i ? { ...x, on: !x.on } : x)) })} className="accent-copper-600" aria-label={it.title} />
                <input value={it.title} onChange={(e) => setDraft({ ...draft, items: draft.items.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} aria-label="Subtask title" className={cx('h-7 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 text-[13px] outline-none focus:border-zinc-300 focus:bg-white', !it.on && 'text-zinc-400 line-through')} />
              </li>
            ))}
          </ul>
          <button type="button" onClick={accept} disabled={draft.busy || !draft.items.some((x) => x.on)} data-testid="breakdown-accept" className="mt-1.5 rounded-md bg-primary px-2.5 py-1 text-[12.5px] font-medium text-on-primary disabled:opacity-50">
            Add {draft.items.filter((x) => x.on).length} subtasks
          </button>
        </div>
      )}
      {depthOk ? (
        <div className="mt-1">
          <QuickAdd variant="inline" defaults={{ parentId: task.id }} focus={[task.id]} testId="subtask-input" placeholder="Add a subtask — “Draft outline fri @maria”" templates={false} />
        </div>
      ) : (
        <p className="mt-1 px-1 text-[11.5px] text-zinc-400" data-testid="subtask-limit">
          Three levels is the limit — deeper work deserves its own task.
        </p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ relations */

function Relations({ task }: { task: Task }) {
  const { data, actions } = useList();
  const [adding, setAdding] = useState<{ kind: 'blockedBy' | 'blocks' | 'relates'; el: HTMLElement } | null>(null);
  const by = (ids: string[]) => ids.map((id) => data.byId.get(id)).filter((x): x is Task => !!x);
  const incoming = (type: DepType) => data.tasks.filter((x) => x.deps.some((d) => d.type === type && d.taskId === task.id));
  const outgoing = (type: DepType) => by(task.deps.filter((d) => d.type === type).map((d) => d.taskId));
  const blockedBy = incoming('blocks');
  const blocking = outgoing('blocks');
  const related = [...outgoing('relates'), ...incoming('relates').filter((x) => !task.deps.some((d) => d.type === 'relates' && d.taskId === x.id))];
  const dupOf = outgoing('duplicate');
  const dups = incoming('duplicate');
  const exclude = [task.id, ...blockedBy, ...blocking, ...related].map((x) => (typeof x === 'string' ? x : x.id));
  const group = (label: string, kind: string, list: Task[], remove: (x: Task) => void, icon: ReactNode, add?: 'blockedBy' | 'blocks' | 'relates') => (
    <div className="mt-1.5" data-deps={kind}>
      <div className="flex items-center gap-1.5 text-[12px] text-zinc-500">
        {icon} {label}
        {add && (
          <button type="button" onClick={(e) => setAdding({ kind: add, el: e.currentTarget })} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" aria-label={`Add: ${label}`} data-add-dep={add}>
            <Icon.plus size={11} />
          </button>
        )}
      </div>
      {list.map((x) => (
        <DepRow key={x.id} task={x} onRemove={() => remove(x)} />
      ))}
    </div>
  );
  return (
    <section className="mt-6" data-testid="relations">
      <h3 className="text-[12px] font-semibold text-zinc-500">Relations</h3>
      {group('Blocked by', 'blockedBy', blockedBy, (x) => actions.unlink(x.id, task.id, 'blocks'), <Icon.ban size={11} />, 'blockedBy')}
      {group('Blocking', 'blocks', blocking, (x) => actions.unlink(task.id, x.id, 'blocks'), <Icon.arrowOut size={11} />, 'blocks')}
      {group('Related', 'relates', related, (x) => (task.deps.some((d) => d.type === 'relates' && d.taskId === x.id) ? actions.unlink(task.id, x.id, 'relates') : actions.unlink(x.id, task.id, 'relates')), <Icon.link size={11} />, 'relates')}
      {dupOf.length > 0 && group('Duplicate of', 'duplicateOf', dupOf, (x) => actions.unlink(task.id, x.id, 'duplicate'), <Icon.merge size={11} />)}
      {dups.length > 0 && group('Duplicates of this', 'duplicates', dups, (x) => actions.unlink(x.id, task.id, 'duplicate'), <Icon.merge size={11} />)}
      <p className="mt-1.5 text-[11.5px] text-zinc-400">Blocking only shows — it never moves dates or statuses.</p>
      {adding && (
        <Floating anchor={adding.el} onClose={() => setAdding(null)} width={320} testId="relation-picker">
          <TaskSearch
            exclude={exclude}
            testId="relation-search"
            placeholder={adding.kind === 'blockedBy' ? 'Which task blocks this one?' : adding.kind === 'blocks' ? 'Which task does this block?' : 'Related to…'}
            onPick={(id) => {
              if (adding.kind === 'blockedBy') actions.link(id, task.id, 'blocks');
              else actions.link(task.id, id, adding.kind === 'blocks' ? 'blocks' : 'relates');
              setAdding(null);
            }}
          />
        </Floating>
      )}
    </section>
  );
}

function DepRow({ task, onRemove }: { task: Task; onRemove: () => void }) {
  const ctx = useList();
  const { data } = ctx;
  const wf = workflowOf(task.projectId ? data.projectById.get(task.projectId) : undefined);
  const st = wf.find((s) => s.id === task.statusId) ?? wf.find((s) => s.category === task.category);
  return (
    <div className="group flex h-8 items-center gap-2 rounded-md px-1 text-[13px] hover:bg-zinc-50" data-dep={task.key}>
      <StatusDefIcon def={{ id: task.statusId, category: task.category }} wf={wf} size={13} />
      <button type="button" onClick={() => ctx.openTask(task)} className={cx('min-w-0 flex-1 truncate text-left hover:underline', isClosed(task.category) && 'text-zinc-400 line-through')}>
        <span className="font-mono text-[11px] text-zinc-400">{task.key}</span> {task.title}
      </button>
      <span className="text-[11.5px] text-zinc-400">{st?.name}</span>
      {data.people.length > 1 && <Avatar id={task.assigneeId} name={data.personName(task.assigneeId)} size={16} />}
      <button type="button" onClick={onRemove} className="rounded p-0.5 text-zinc-400 opacity-0 group-hover:opacity-100 hover:text-zinc-900 focus:opacity-100" aria-label={`Remove the link to ${task.key}`} data-testid="dep-remove">
        <Icon.x size={11} />
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ activity */

interface ActivityItem {
  id: string;
  at: string;
  actorId: string | null;
  via: string | null;
  kind: string;
  payload: Record<string, unknown> | null;
}

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' });
};

/** The history of a task — a query (history is not in the synced graph), read again when the task changes. */
function useActivity(task: Task): { list: ActivityItem[] | null; error: string | null } {
  const store = useStore();
  const [list, setList] = useState<ActivityItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    const t = setTimeout(() => {
      store
        .http<{ result: ActivityItem[] }>('POST', '/v1/queries/tasks.task.activity', { input: { taskId: task.id } }, { signal: ac.signal })
        .then((r) => {
          setList(r.result);
          setError(null);
        })
        .catch((e: unknown) => !ac.signal.aborted && setError((e as Error).message));
    }, 400);
    return () => {
      clearTimeout(t);
      ac.abort();
    };
  }, [store, task]);
  return { list, error };
}

/** What the cycle automations and people did to a task's cycle (ADR 0015 §3). */
function cycleText(p: Record<string, unknown>): string {
  const from = p.fromName as string | null;
  const to = p.toName as string | null;
  switch (p.reason) {
    case 'rollover':
      return `moved from ${from} to ${to} — ${from} ended with it open`;
    case 'started':
      return `added it to ${to} — work started`;
    case 'reopened':
      return to ? `moved from ${from} to ${to} — reopened after ${from} closed` : `moved it to the backlog — reopened after ${from} closed`;
    case 'rhythm':
      return to ? `moved from ${from} to ${to} — the project changed its rhythm` : `moved it to the backlog — the project changed its rhythm`;
    case 'epic':
      return `took it out of ${from} — an epic spans cycles`;
    case 'parent':
      return `${to ? `added it to ${to}` : 'moved it to the backlog'} with its parent ${p.parentKey as string}`;
    default:
      return to ? `added it to ${to}${from ? ` (was ${from})` : ''}` : `moved it to the backlog${from ? ` (was ${from})` : ''}`;
  }
}

function Activity({ activity }: { activity: { list: ActivityItem[] | null; error: string | null } }) {
  const { data } = useList();
  const { list, error } = activity;
  const keyOf = (id: unknown) => (typeof id === 'string' ? (data.byId.get(id)?.key ?? 'a task') : '');
  const text = (a: ActivityItem): string => {
    const p = a.payload ?? {};
    switch (a.kind) {
      case 'created':
        if (p.repeatOf) return `created it — the next in the series after ${p.repeatOfKey as string}`;
        if (p.copyOf) return `made it as a copy of ${p.copyOfKey as string}`;
        if (p.parentId) return `created it as a subtask of ${keyOf(p.parentId)}`;
        return 'created the task';
      case 'status':
        return `changed the status: ${(p.fromName as string) ?? '?'} → ${(p.toName as string) ?? '?'}${p.reason === 'workflow' ? ' (the workflow changed)' : ''}`;
      case 'recurrence':
        return p.ended ? 'the series ended' : `repeats — the next one is ${p.nextKey as string}`;
      case 'restored':
        return 'restored it from Trash';
      case 'deleted':
        return 'moved it to Trash';
      case 'project':
        return `moved it: ${(p.fromKey as string) ?? '?'} → ${(p.toKey as string) ?? '?'}`;
      case 'skipped':
        return 'skipped this occurrence';
      case 'duplicate':
        return `marked it a duplicate of ${p.ofKey as string}`;
      case 'reverted':
        return 'undid a change';
      case 'link':
        return `linked it: ${p.type === 'blocks' ? 'blocks' : p.type === 'relates' ? 'related to' : 'duplicates'} ${keyOf(p.to)}`;
      case 'unlink':
        return `removed the link to ${keyOf(p.to)}`;
      case 'context':
        return p.on ? 'linked a message as context' : 'removed a linked message';
      case 'requested':
        return 'was asked for by another module';
      case 'parent':
        return p.to ? `made it a subtask of ${keyOf(p.to)}` : 'made it a top-level task';
      case 'assignee':
        return p.to ? `assigned it to ${data.personName(p.to as string)}` : 'removed the assignee';
      case 'dates': {
        const f = (p.from ?? {}) as Record<string, string | null>;
        const t = (p.to ?? {}) as Record<string, string | null>;
        const parts: string[] = [];
        if (f.startOn !== t.startOn || f.startTime !== t.startTime) parts.push(`When ${t.startOn ? `${shortDay(t.startOn, data.today)}${t.startTime ? ` ${t.startTime}` : ''}` : 'none'}`);
        if (f.dueOn !== t.dueOn) parts.push(`Deadline ${t.dueOn ? shortDay(t.dueOn, data.today) : 'none'}`);
        return `changed the dates: ${parts.join(', ') || 'no change'}`;
      }
      case 'template':
        return `created it from the template “${p.name as string}”`;
      case 'title':
        return `renamed it: “${p.from as string}” → “${p.to as string}”`;
      case 'description':
        return p.item ? `${p.ticked ? 'ticked' : 'unticked'} “${p.item as string}”` : 'edited the description';
      case 'priority':
        return `set the priority: ${PRIORITY_NAMES[p.from as keyof typeof PRIORITY_NAMES] ?? 'none'} → ${PRIORITY_NAMES[p.to as keyof typeof PRIORITY_NAMES] ?? 'none'}`;
      case 'labels': {
        const add = (p.added as string[] | undefined) ?? [];
        const rem = (p.removed as string[] | undefined) ?? [];
        return [add.length ? `added the label${add.length > 1 ? 's' : ''} ${add.join(', ')}` : '', rem.length ? `removed ${rem.join(', ')}` : ''].filter(Boolean).join(' and ');
      }
      case 'repeat': {
        const r = parseRRule(p.to as string | null);
        return r ? `set it to repeat: ${describeRecurrence(r)}` : 'stopped the repeat';
      }
      case 'milestone':
        return p.on ? 'marked it a milestone' : 'made it not a milestone';
      case 'cycle':
        return cycleText(p);
      case 'type':
        return `changed the type: ${TYPE_LABEL[(p.from as keyof typeof TYPE_LABEL) ?? 'task'] ?? p.from} → ${TYPE_LABEL[(p.to as keyof typeof TYPE_LABEL) ?? 'task'] ?? p.to}`;
      case 'estimate':
        return p.to === null ? 'removed the estimate' : `estimated it at ${p.to as number} point${p.to === 1 ? '' : 's'}${p.from !== null ? ` (was ${p.from as number})` : ''}`;
      default:
        return a.kind;
    }
  };
  const who = (a: ActivityItem) => (a.via === 'recurrence' || a.via === 'system' || a.via === 'cycle' ? 'Koles' : !a.actorId ? 'Someone' : a.actorId === data.me ? 'You' : data.personName(a.actorId).split(/\s+/)[0]);
  const VIA: Record<string, string> = { ai: 'via Koles AI', recurrence: 'via Recurrence', template: 'via Template', cycle: 'via Cycle automation', system: 'via Koles' };
  return (
    <section className="mt-6 pb-8">
      <h3 className="flex items-center gap-1.5 text-[12px] font-semibold text-zinc-500">
        <Icon.history size={12} /> Activity
      </h3>
      {error && <div className="mt-1 text-[12px] text-red-600">Could not read the history: {error}</div>}
      {!list && !error && <div className="mt-1 text-[12px] text-zinc-400">Loading…</div>}
      <ul className="mt-1.5 space-y-1.5" data-testid="task-activity">
        {list?.toReversed().map((a) => (
          <li key={a.id} className="flex items-start gap-2 text-[12.5px] text-zinc-500" data-activity={a.kind}>
            {a.via === 'ai' ? <Icon.sparkles size={13} className="mt-0.5 text-copper-500" /> : a.via === 'recurrence' ? <Icon.repeat size={13} className="mt-0.5 text-zinc-400" /> : <Avatar id={a.actorId} name={a.actorId ? data.personName(a.actorId) : ''} size={16} />}
            <span className="min-w-0 flex-1">
              <span className="font-medium text-zinc-800">{who(a)}</span> {text(a)}
              {a.via && VIA[a.via] && (
                <span className="ml-1 rounded bg-zinc-100 px-1 text-[10.5px] text-zinc-500" data-via={a.via}>
                  {VIA[a.via]}
                </span>
              )}
            </span>
            <span className="shrink-0 text-[11px] text-zinc-400" title={new Date(a.at).toLocaleString()}>
              {ago(a.at)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
