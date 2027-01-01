/**
 * Every change the tasks UI makes (ADR 0017 §4–5): a list of steps — commands of the model, never a direct store
 * mutation — sent with `runBatch` as ONE transaction, with one "<what was done> · Undo" toast (⌘Z). Single edits go the same
 * way, so each of them is undoable too. More than 100 steps are split with `chunk` into several batches (the person is
 * told), and their Undo reverts all of them, the last first.
 */
import { useCallback, useMemo } from 'react';
import { aiApply, chunk, MAX_BATCH_STEPS, useMe, useShortcut, useStore, useUndoToast, type BatchStep, type SyncStore } from '@koles/client';
import { firstFit, parseRRule } from '../domain/recurrence.ts';
import { ancestorsOf, descendantsOf } from '../domain/tree.ts';
import { epicOf } from '../domain/cycles.ts';
import { signal, type Project, type Task, type TasksData } from './model.ts';
import type { BoardOpts, DepType, GroupBy, Layout, Priority, SortBy, StatusCategory, TaskQuery, TaskType } from '../shared.ts';

/** A bulk action that did not fit in one batch: all of its txIds, so one Undo reverts them all. */
interface Group {
  txIds: string[];
  label: string;
  at: number;
  state: 'done' | 'undoing' | 'undone' | 'failed';
  text?: string;
}
export const bulkGroup = signal<Group | null>(null);
/** A short notice the screen shows (nothing to change, a limit, a large action split into batches). */
export const notice = signal<{ text: string; at: number } | null>(null);
export const say = (text: string) => notice.set({ text, at: Date.now() });

async function undoGroup(store: SyncStore, g: Group) {
  bulkGroup.set({ ...g, state: 'undoing' });
  let undone = 0;
  const conflicts: string[] = [];
  try {
    for (const tx of g.txIds.toReversed()) {
      const r = await store.undo(tx);
      undone += r.undone.length;
      conflicts.push(...r.conflicts.map((c) => `“${c.title}” — ${c.reason}`));
    }
    bulkGroup.set({ ...g, state: 'undone', text: `Undone ${undone} changes${conflicts.length ? `, not undone ${conflicts.length}: ${conflicts.join('; ')}` : ''}` });
  } catch (e) {
    bulkGroup.set({ ...g, state: 'failed', text: `Undo failed: ${(e as Error).message}` });
  }
}

/**
 * ⌘Z for a split bulk action (while it is the last thing done here); the shell's toast owns ⌘Z otherwise. A shortcut of the
 * focused pane (ADR 0018 §7): the registry runs before the shell's own ⌘Z, and a key taken here is not undone twice.
 */
export function useGroupUndoKey() {
  const store = useStore();
  const toast = useUndoToast();
  const current = toast?.current;
  useShortcut(
    ['meta+z', 'ctrl+z'],
    () => {
      const g = bulkGroup.get();
      if (!g || g.state !== 'done') return false;
      if (current && current.kind === 'done' && current.at > g.at) return false; // something newer (an AI plan) is the last action
      void undoGroup(store, g);
      return true; // the key's default is prevented: the shell's ⌘Z sees it and leaves it to us
    },
    { scope: 'pane' },
  );
}

export const undoBulkGroup = (store: SyncStore) => {
  const g = bulkGroup.get();
  if (g?.state === 'done') void undoGroup(store, g);
};

export function useBulkGroup() {
  return bulkGroup.use();
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export type Actions = ReturnType<typeof useActions>;

/** The commands behind every control of the tasks UI, bound to the current data. */
export function useActions(data: TasksData) {
  const store = useStore();
  const toast = useUndoToast();
  const me = useMe();
  const can = useCallback((command: string) => me.commands.some((c) => c.name === command), [me.commands]);

  const commit = useCallback(
    (label: string, steps: BatchStep[], onDone?: (results: unknown[]) => void): string | null => {
      if (!steps.length) return null;
      const parts = chunk(steps, MAX_BATCH_STEPS);
      if (parts.length === 1) {
        const h = store.runBatch(parts[0]!);
        bulkGroup.set(null);
        if (toast) toast.show(h.txId, label, h);
        if (onDone) h.then((r) => onDone(r.results)).catch(() => undefined);
        return h.txId;
      }
      // Too big for one transaction: several batches, one toast whose Undo reverts all of them (the last first).
      const handles = parts.map((p) => store.runBatch(p));
      const g: Group = { txIds: handles.map((h) => h.txId), label: `${label} (${parts.length} batches of up to ${MAX_BATCH_STEPS})`, at: Date.now(), state: 'done' };
      bulkGroup.set(g);
      say(`${steps.length} changes are sent as ${parts.length} batches of up to ${MAX_BATCH_STEPS}: if one is refused, the others still apply. Undo reverts all of them.`);
      Promise.all(handles).catch((e: unknown) => bulkGroup.set((cur) => (cur?.txIds[0] === g.txIds[0] ? { ...g, state: 'failed', text: `${(e as Error).message} — that batch rolled back` } : cur)));
      return g.txIds.at(-1)!;
    },
    [store, toast],
  );

  return useMemo(() => {
    const t = (id: string) => data.byId.get(id);
    const update = (ids: readonly string[], patch: Record<string, unknown>, expectedVersion?: number): BatchStep[] =>
      ids.filter((id) => t(id)).map((id) => ({ command: 'tasks.task.update', input: { id, ...patch }, ...(expectedVersion && { expectedVersion }) }));
    const name = (ids: readonly string[]) => (ids.length === 1 ? (t(ids[0]!)?.key || `“${t(ids[0]!)?.title ?? 'task'}”`) : plural(ids.length, 'task'));
    // a label is the toast's whole text (no prefix is added): “Completed WEB-6”, “Moved WEB-9 to Cycle 1”, “3 tasks → Urgent”
    const moved = (ids: readonly string[], category: StatusCategory | undefined, label: string) => (category === 'done' ? `Completed ${name(ids)}` : `${name(ids)} → ${label}`);
    /**
     * Closing the last open piece of an epic only suggests closing the epic (grill E5) — never closes it: a notice names it,
     * its page has “close the epic”.
     */
    const epicHint = (ids: readonly string[]) => {
      const closing = new Set(ids);
      const epics = new Map(ids.map((id) => t(id)).filter((x): x is Task => !!x).flatMap((x) => (epicOf(data.byId, x) ? [[epicOf(data.byId, x)!.id, epicOf(data.byId, x)!] as const] : [])));
      for (const e of epics.values()) {
        if (e.category !== 'todo' && e.category !== 'doing') continue;
        const rest = descendantsOf(data.children, e.id).filter((d) => !closing.has(d.id) && (d.category === 'todo' || d.category === 'doing'));
        if (!rest.length) return say(`Everything in ${e.key} “${e.title}” is done — close the epic on its page when you are ready.`);
      }
    };
    /** Roots of a selection: a task whose ancestor is also selected goes with it. */
    const roots = (ids: readonly string[]) => {
      const set = new Set(ids);
      return ids.filter((id) => {
        const x = t(id);
        return x && !ancestorsOf(data.byId, x).some((a) => set.has(a.id));
      });
    };

    return {
      commit,
      can,
      create(input: Record<string, unknown> & { title: string }, label = `Created “${input.title}”`) {
        const id = (input.id as string | undefined) ?? crypto.randomUUID();
        commit(label, [{ command: 'tasks.task.create', input: { ...input, id } }]);
        return id;
      },
      /** A text is sent with the version it was made from: someone else's newer one is not overwritten (`useTextEdit`). */
      rename(id: string, title: string, expectedVersion?: number) {
        const x = t(id);
        if (!x || !title.trim() || title.trim() === x.title) return;
        commit(`Renamed ${x.key || 'the task'}`, update([id], { title: title.trim() }, expectedVersion));
      },
      /** Space: done when any of them is open, else reopen all. */
      toggleDone(ids: readonly string[]) {
        const list = ids.map(t).filter((x): x is Task => !!x);
        if (!list.length) return;
        const done = list.some((x) => x.category === 'todo' || x.category === 'doing');
        commit(`${done ? 'Completed' : 'Reopened'} ${name(ids)}`, list.map((x) => ({ command: 'tasks.task.complete', input: { id: x.id, done, today: data.today } })));
        if (done) epicHint(list.map((x) => x.id));
      },
      setStatus(ids: readonly string[], statusId: string, label: string, category?: StatusCategory) {
        commit(moved(ids, category, label), update(ids, { statusId }));
        if (category === 'done' || category === 'cancelled') epicHint(ids);
      },
      setCategory(ids: readonly string[], category: StatusCategory, label: string) {
        commit(moved(ids, category, label), update(ids, { category }));
        if (category === 'done' || category === 'cancelled') epicHint(ids);
      },
      assign(ids: readonly string[], personId: string | null) {
        commit(`${name(ids)} → ${personId ? data.personName(personId) : 'no assignee'}`, update(ids, { assigneeId: personId }));
      },
      setPriority(ids: readonly string[], priority: Priority | null, label: string) {
        commit(`${name(ids)} → ${label}`, update(ids, { priority }));
      },
      /** Toggle one label on every task: added to all unless all of them have it. Only the label itself is sent: another person's label put on meanwhile stays. */
      toggleLabel(ids: readonly string[], labelId: string) {
        const list = ids.map(t).filter((x): x is Task => !!x);
        const all = list.every((x) => x.labelIds.includes(labelId));
        const l = data.labelById.get(labelId)?.name ?? 'label';
        commit(
          `${all ? 'Removed' : 'Added'} ${l}: ${name(ids)}`,
          update(list.map((x) => x.id), { [all ? 'removeLabelIds' : 'addLabelIds']: [labelId] }),
        );
      },
      /** A new label of the space, attached to the tasks in the same transaction. */
      createLabel(ids: readonly string[], labelName: string) {
        const id = crypto.randomUUID();
        commit(`New label ${labelName}: ${name(ids)}`, [
          { command: 'tasks.label.create', input: { id, name: labelName, color: Math.floor(Math.random() * 360) } },
          ...update(ids, { addLabelIds: [id] }),
        ]);
      },
      setWhen(ids: readonly string[], day: string | null, time: string | null, label: string) {
        commit(`${name(ids)} → When ${label}`, update(ids, { startOn: day, startTime: day ? time : null }));
      },
      setDeadline(ids: readonly string[], day: string | null, label: string) {
        commit(`${name(ids)} → Deadline ${label}`, update(ids, { dueOn: day }));
      },
      /** Move to another project (or none = private): only top-level tasks move, their subtasks go with them. */
      moveToProject(ids: readonly string[], project: Project | null) {
        const top = roots(ids).filter((id) => !t(id)?.parentId && t(id)?.projectId !== (project?.id ?? null));
        if (!top.length) return say(ids.some((id) => t(id)?.parentId) ? 'A subtask lives in its parent’s project — move the top-level task.' : 'Already there.');
        commit(`${name(top)} → ${project ? project.name : 'no project (private)'}`, update(top, { projectId: project?.id ?? null }));
      },
      setParent(id: string, parentId: string | null) {
        const p = parentId ? t(parentId) : null;
        commit(`${name([id])} → ${p ? `under ${p.key}` : 'top level'}`, update([id], { parentId }));
      },
      /* development projects (ADR 0015, L5d): type, story points, cycle — the server keeps the rules, the UI says why */
      setType(ids: readonly string[], type: TaskType, label: string) {
        const list = ids.map(t).filter((x): x is Task => !!x && data.isDev(x.projectId));
        const ok = type === 'epic' ? list.filter((x) => !x.parentId) : list;
        if (ok.length < list.length) say('An epic lives at the top of the tree — a subtask can’t be one.');
        commit(`${name(ok.map((x) => x.id))} → ${label}`, update(ok.map((x) => x.id), { type }));
      },
      setEstimate(ids: readonly string[], estimate: number | null) {
        const list = ids.map(t).filter((x): x is Task => !!x && data.isDev(x.projectId));
        const ok = list.filter((x) => x.type !== 'epic');
        if (ok.length < list.length) say('An epic has no estimate of its own — it is the sum of its children.');
        commit(`${name(ok.map((x) => x.id))} → ${estimate === null ? 'not estimated' : `${estimate} point${estimate === 1 ? '' : 's'}`}`, update(ok.map((x) => x.id), { estimate }));
      },
      /** A cycle (or the backlog): the open subtasks follow their parent (the server does it in the same transaction). */
      setCycle(ids: readonly string[], cycle: { id: string; number: number } | null) {
        const list = ids.map(t).filter((x): x is Task => !!x && data.isDev(x.projectId));
        const ok = roots(list.filter((x) => x.type !== 'epic').map((x) => x.id));
        if (ok.length < list.length && list.some((x) => x.type === 'epic')) say('An epic spans cycles — put its stories into the cycle instead.');
        commit(`Moved ${name(ok)} to ${cycle ? `Cycle ${cycle.number}` : 'the backlog'}`, update(ok, { cycleId: cycle?.id ?? null }));
      },
      /** Development on / off; turning it on makes the rhythm of cycles (two weeks from Monday) on the server. */
      setDevelopment(id: string, on: boolean) {
        const p = data.projectById.get(id);
        commit(`${p?.name ?? 'The project'}: development ${on ? 'on' : 'off'}`, [{ command: 'tasks.project.update', input: { id, development: on } }]);
      },
      updateCycle(id: string, patch: { name?: string | null; goal?: string | null; capacity?: Record<string, number> | null }) {
        const c = data.cycleById.get(id);
        commit(`Updated Cycle ${c?.number ?? ''}`, [{ command: 'tasks.cycle.update', input: { id, ...patch } }]);
      },
      addBlocker(blockerId: string, blockedId: string) {
        commit(`${t(blockerId)?.key ?? 'Task'} blocks ${t(blockedId)?.key ?? 'task'}`, [{ command: 'tasks.dependency.add', input: { from: blockerId, to: blockedId, type: 'blocks' } }]);
      },
      removeBlocker(blockerId: string, blockedId: string) {
        commit(`${t(blockerId)?.key ?? 'Task'} no longer blocks ${t(blockedId)?.key ?? 'task'}`, [{ command: 'tasks.dependency.remove', input: { from: blockerId, to: blockedId, type: 'blocks' } }]);
      },
      /** A repeating task without dates starts on the first day that fits its rule (as `create` does, ADR 0013 §2). */
      setRecurrence(ids: readonly string[], rrule: string | null, fromCompletion: boolean, label: string) {
        const rule = parseRRule(rrule, fromCompletion);
        const steps = ids
          .map(t)
          .filter((x): x is Task => !!x)
          .map((x) => ({
            command: 'tasks.task.update',
            input: { id: x.id, recurrence: rrule, recurFromCompletion: rrule ? fromCompletion : false, ...(rule && !x.startOn && !x.dueOn ? { startOn: firstFit(rule, data.today) } : {}) },
          }));
        commit(`${name(ids)} → ${label}`, steps);
      },
      reorder(id: string, rank: string) {
        commit(`Moved ${name([id])}`, update([id], { rank }));
      },
      /** A board / calendar drop (L5b-3): the fields of one task in ONE step — status + rank, or both dates. */
      place(id: string, patch: Record<string, unknown>, label: string) {
        commit(label, update([id], patch));
      },
      /**
       * A Gantt drag or ←/→ (L5c): the dates of one task and — with “Move dependents” switched on — of what waits on it,
       * ONE batch (one Undo reverts all of them).
       */
      moveDates(id: string, dates: { startOn: string | null; dueOn: string | null }, dependents: ReadonlyArray<{ id: string; startOn: string | null; dueOn: string | null }>, label: string) {
        const steps = [id, ...dependents.map((x) => x.id)].flatMap((x, i) => update([x], i === 0 ? dates : { startOn: dependents[i - 1]!.startOn, dueOn: dependents[i - 1]!.dueOn }));
        commit(dependents.length ? `${label} · moved ${plural(dependents.length, 'dependent')} with it` : label, steps);
      },
      /** “Keep the plan” (L5c): the dates of these tasks of a project / saved view, as they are now; replaces the earlier one. */
      takeBaseline(scope: string, taskIds: readonly string[], dated: number) {
        commit(`Kept the plan: ${plural(dated, 'task')}`, [{ command: 'tasks.baseline.take', input: { id: crypto.randomUUID(), scope, taskIds } }]);
      },
      forgetBaseline(id: string) {
        commit('Forgot the kept plan', [{ command: 'tasks.baseline.delete', input: { id } }]);
      },
      trash(ids: readonly string[]) {
        const top = roots(ids);
        if (!top.length) return;
        const withKids = top.some((id) => (data.children.get(id)?.length ?? 0) > 0);
        commit(`Moved to Trash: ${name(top)}${withKids ? ' with subtasks' : ''}`, top.map((id) => ({ command: 'tasks.task.delete', input: { id } })));
      },
      restore(id: string, label: string) {
        commit(`Restored ${label}`, [{ command: 'tasks.task.restore', input: { id } }]);
      },
      /** For good (not undoable): owner/admin any task (`purge`), others their own (`purgeOwn`; the server checks). */
      purge(id: string) {
        const command = can('tasks.task.purge') ? 'tasks.task.purge' : can('tasks.task.purgeOwn') ? 'tasks.task.purgeOwn' : null;
        if (!command) return say('Your role may not delete tasks for good.');
        void store.runBatch([{ command, input: { id } }]).catch(() => undefined);
      },
      canPurge: () => can('tasks.task.purge') || can('tasks.task.purgeOwn'),
      remind(taskId: string, at: Date) {
        commit(`Reminder for ${name([taskId])} at ${at.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`, [{ command: 'tasks.reminder.create', input: { id: crypto.randomUUID(), taskId, remindAt: at.toISOString() } }]);
      },
      unremind(reminderId: string) {
        commit('Removed a reminder', [{ command: 'tasks.reminder.delete', input: { id: reminderId } }]);
      },
      applyTemplate(templateId: string, overrides: Record<string, unknown> = {}) {
        const tp = data.templates.find((x) => x.id === templateId);
        const newId = crypto.randomUUID();
        commit(`New task from “${tp?.name ?? 'template'}”`, [{ command: 'tasks.template.apply', input: { id: templateId, newId, overrides } }]);
        return newId;
      },
      deleteTemplate(templateId: string) {
        const tp = data.templates.find((x) => x.id === templateId);
        commit(`Deleted template “${tp?.name ?? ''}”`, [{ command: 'tasks.template.delete', input: { id: templateId } }]);
      },

      /* ---------------- L5b-2: quick add, full view, projects, views, AI */

      /** Several new tasks (a pasted list, a draft): one batch, one Undo. */
      createMany(inputs: Array<Record<string, unknown> & { title: string }>, label = `Created ${plural(inputs.length, 'task')}`) {
        const withIds = inputs.map((i) => ({ ...i, id: (i.id as string | undefined) ?? crypto.randomUUID() }));
        commit(label, withIds.map((input) => ({ command: 'tasks.task.create', input })));
        return withIds.map((i) => i.id);
      },
      describe(id: string, description: string, expectedVersion?: number) {
        const x = t(id);
        if (!x || x.description === description) return;
        commit(`Edited the description of ${x.key || 'the task'}`, update([id], { description }, expectedVersion));
      },
      /** Tick or untick one item of the checklist in the description: the item is sent, not the text around it. */
      check(id: string, item: { line: number; text: string }, done: boolean) {
        commit(`${done ? 'Ticked' : 'Unticked'} “${item.text}” in ${name([id])}`, [{ command: 'tasks.task.check', input: { id, line: item.line, text: item.text, done } }]);
      },
      /** A copy with its open subtasks next to it; `onKey` gets the new key (the server makes it). */
      duplicate(id: string, onKey?: (key: string, id: string) => void) {
        const newId = crypto.randomUUID();
        commit(`Duplicated ${name([id])}`, [{ command: 'tasks.task.duplicate', input: { id, newId } }], (r) => onKey?.((r[0] as { key: string }).key, newId));
        return newId;
      },
      markDuplicate(id: string, of: string) {
        commit(`${name([id])} is a duplicate of ${t(of)?.key ?? 'a task'}`, [{ command: 'tasks.task.markDuplicate', input: { id, of } }]);
      },
      milestone(id: string, on: boolean) {
        commit(`${name([id])} ${on ? 'is a milestone' : 'is not a milestone'}`, update([id], { milestone: on }));
      },
      skip(id: string) {
        commit(`Skipped ${name([id])}`, [{ command: 'tasks.task.skip', input: { id, today: data.today } }]);
      },
      follow(id: string, on: boolean) {
        commit(`${on ? 'Following' : 'Stopped following'} ${name([id])}`, [{ command: 'tasks.task.follow', input: { id, on } }]);
      },
      saveTemplate(id: string, templateName: string) {
        commit(`Saved template “${templateName}”`, [{ command: 'tasks.template.create', input: { id: crypto.randomUUID(), fromTaskId: id, name: templateName } }]);
      },
      /** A link between two tasks: `from` blocks / relates to / duplicates `to`. */
      link(from: string, to: string, type: DepType) {
        const verb = type === 'blocks' ? 'blocks' : type === 'relates' ? 'relates to' : 'duplicates';
        commit(`${t(from)?.key ?? 'Task'} ${verb} ${t(to)?.key ?? 'task'}`, [{ command: 'tasks.dependency.add', input: { from, to, type } }]);
      },
      unlink(from: string, to: string, type: DepType) {
        commit(`Removed the link ${t(from)?.key ?? ''} – ${t(to)?.key ?? ''}`, [{ command: 'tasks.dependency.remove', input: { from, to, type } }]);
      },
      /** T1: a message dropped on the task — its Linked context (the task's card shows under the message). */
      linkMessage(taskId: string, messageId: string) {
        const x = t(taskId);
        if (!x) return;
        if (x.sourceMessageId === messageId) return say(`That message is where ${x.key} came from — it is its Source already.`);
        if ((x.linked ?? []).some((l) => l.messageId === messageId)) return say(`That message is linked to ${x.key} already.`);
        commit(`Linked a message to ${x.key || 'the task'}`, [{ command: 'tasks.task.linkMessage', input: { taskId, messageId } }]);
      },
      unlinkMessage(taskId: string, messageId: string) {
        commit(`Removed a linked message from ${t(taskId)?.key || 'the task'}`, [{ command: 'tasks.task.unlinkMessage', input: { taskId, messageId } }]);
      },
      addSubtasks(parentId: string, titles: string[]) {
        const steps = titles.map((title) => ({ command: 'tasks.task.create', input: { id: crypto.randomUUID(), title, parentId } }));
        commit(`Added ${plural(titles.length, 'subtask')} to ${name([parentId])}`, steps);
      },
      /** An AI plan's steps, applied in one transaction under a run id (`/v1/ai/apply`, source = ai) with one Undo. */
      async applyAi(runId: string, steps: Array<{ command: string; input: Record<string, unknown> }>, label: string) {
        if (!steps.length) return;
        try {
          const r = await aiApply(store, runId, steps);
          bulkGroup.set(null);
          toast?.show(r.txId, label);
        } catch (e) {
          say(`Could not apply: ${(e as Error).message}`);
        }
      },

      createProject(
        input: { id: string; name: string; key: string; color: number; isPrivate: boolean; memberIds: string[]; preset: 'simple' | 'team' | 'development' },
        dev?: { share?: string | null; cadence?: { weeks: number; startDay: number; cooldownWeeks: number; ahead: number } },
      ) {
        const steps: BatchStep[] = [{ command: 'tasks.project.create', input }];
        if (input.preset === 'development' && dev?.share) steps.push({ command: 'tasks.project.shareCadence', input: { projectId: input.id, withProjectId: dev.share } });
        else if (input.preset === 'development' && dev?.cadence) steps.push({ command: 'tasks.cadence.update', input: { projectId: input.id, ...dev.cadence } });
        commit(`Created project ${input.name} (${input.key})`, steps);
      },
      /** Settings of a project in one batch: its fields, then its workflow (removed statuses → `remap`). */
      /**
       * Settings of a project in one batch: its fields (development on / off), its workflow (removed statuses → `remap`), then
       * — development — the rhythm it shares (`shareCadence`) and the rhythm's settings (`cadence.update`). One Undo.
       */
      saveProject(
        id: string,
        patch: Record<string, unknown>,
        workflow?: { statuses: Array<{ id: string; name: string; category: StatusCategory; wipLimit: number | null }>; remap: Record<string, string> },
        dev?: { share?: string | null; cadence?: { weeks: number; startDay: number; cooldownWeeks: number; ahead: number } },
      ) {
        const p = data.projectById.get(id);
        const steps: BatchStep[] = [];
        if (Object.keys(patch).length) steps.push({ command: 'tasks.project.update', input: { id, ...patch } });
        if (workflow) steps.push({ command: 'tasks.project.setWorkflow', input: { id, statuses: workflow.statuses, ...(Object.keys(workflow.remap).length && { remap: workflow.remap }) } });
        if (dev?.share !== undefined) steps.push({ command: 'tasks.project.shareCadence', input: { projectId: id, withProjectId: dev.share } });
        if (dev?.cadence) steps.push({ command: 'tasks.cadence.update', input: { projectId: id, ...dev.cadence } });
        commit(`Saved the settings of ${p?.name ?? 'the project'}`, steps);
      },
      duplicateProject(id: string, onKey?: (key: string) => void) {
        const p = data.projectById.get(id);
        commit(`Duplicated ${p?.name ?? 'the project'}`, [{ command: 'tasks.project.duplicate', input: { id, newId: crypto.randomUUID() } }], (r) => onKey?.((r[0] as { key: string }).key));
      },
      archiveProject(id: string, archived: boolean) {
        const p = data.projectById.get(id);
        commit(`${archived ? 'Archived' : 'Restored'} ${p?.name ?? 'the project'}`, [{ command: 'tasks.project.update', input: { id, archived } }]);
      },

      createView(input: { id: string; name: string; scope: string; layout: Layout; query: TaskQuery; groupBy: GroupBy; sortBy: SortBy; board?: BoardOpts | null; cycleBoard?: BoardOpts | null; sharedProjectId: string | null }) {
        commit(`Saved view “${input.name}”`, [{ command: 'tasks.view.create', input }]);
      },
      updateView(id: string, patch: Record<string, unknown>, label?: string) {
        const v = data.views.find((x) => x.id === id);
        commit(label ?? `Updated view “${v?.name ?? ''}”`, [{ command: 'tasks.view.update', input: { id, ...patch } }]);
      },
      deleteView(id: string) {
        const v = data.views.find((x) => x.id === id);
        commit(`Deleted view “${v?.name ?? ''}”`, [{ command: 'tasks.view.delete', input: { id } }]);
      },
    };
  }, [commit, can, data, store, toast]);
}
