/**
 * The live card of a task in a message (ADR 0018 §7 slot `cards`; mod-messenger-ux «Живая карточка объекта: статус,
 * исполнитель, срок обновляются в реальном времени; действия прямо из карточки»; prototype `ObjectCard#TaskCard`): its key
 * and title (open it), the status (changed from the card), the assignee, the dates, the project and “Take it”. Drawn by any
 * discussion that shows a message naming the task (`WEB-12`) or one the task was made from — only when the reader sees the
 * task (a key they cannot see stays text, a relation to it is not sent); a task that goes while shown leaves a neutral
 * plaque. Every change is one command with the shared Undo toast.
 */
import { localToday, useEntity, useMe, usePeople, useSlots, useStore, useUndoToast } from '@koles/client';
import { PROJECT, TASK, type ProjectData, type TaskData } from '../shared.ts';
import { flatten, isClosed, workflowOf, type Project } from './model.ts';
import { dataOf } from './snapshot.ts';
import { DeadlineChip, Icon, ProjectDot, StatusDefIcon, WhenChip, cx } from './ui.tsx';

export function TaskCard({ id }: { id: string }) {
  const e = useEntity<TaskData>(id);
  const pe = useEntity<ProjectData>(e?.data.projectId ?? null);
  const me = useMe();
  const people = usePeople();
  const host = useSlots();
  const store = useStore();
  const undo = useUndoToast();
  if (!e || e.type !== TASK) {
    return (
      <div className="flex max-w-[520px] items-center gap-2 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-2.5 py-2 text-[12.5px] text-zinc-500" data-testid="task-card-hidden">
        <Icon.lock size={12} /> Task in a private project
      </div>
    );
  }
  const t = dataOf<TaskData>(e); // complete: a field withheld by the server (K6) reads as its neutral value
  const project = pe && pe.type === PROJECT ? (flatten(pe) as Project) : undefined;
  const wf = workflowOf(project);
  const st = wf.find((s) => s.id === t.statusId) ?? wf.find((s) => s.category === t.category) ?? wf[0]!;
  const open = !isClosed(t.category);
  const can = me.commands.some((c) => c.name === 'tasks.task.update');
  const today = localToday();
  const run = (input: Record<string, unknown>, label: string) => {
    const h = store.runBatch([{ command: 'tasks.task.update', input: { id, ...input } }]);
    if (undo) undo.show(h.txId, label, h);
    else h.catch(() => undefined);
  };
  return (
    <div className="max-w-[520px] rounded-lg border border-zinc-200 bg-white p-2.5 hover:border-zinc-300" data-testid="task-card" data-task={id} data-key={t.key}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          <StatusDefIcon def={st} wf={wf} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <button type="button" onClick={() => host.open(id)} className="group flex max-w-full items-baseline gap-1.5 text-left" data-testid="task-card-open">
            <span className="shrink-0 font-mono text-[11px] text-zinc-400">{t.key}</span>
            <span className={cx('truncate text-[13px] font-medium group-hover:underline', !open && 'text-zinc-400 line-through')} data-testid="task-card-title">
              {t.title}
            </span>
          </button>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-zinc-500">
            {can ? (
              <select
                value={st.id}
                onChange={(ev) => {
                  const next = wf.find((s) => s.id === ev.target.value);
                  if (next) run(project ? { statusId: next.id } : { category: next.category }, `${t.key}: ${next.name}`);
                }}
                aria-label="Status"
                className="h-6 rounded-md border border-zinc-200 bg-white px-1 text-[12px] font-medium text-zinc-800"
                data-testid="task-card-status"
              >
                {wf.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="font-medium text-zinc-700" data-testid="task-card-status">
                {st.name}
              </span>
            )}
            <span data-testid="task-card-assignee">{t.assigneeId ? people.name(t.assigneeId) : <span className="text-zinc-400">No assignee</span>}</span>
            <WhenChip task={t} today={today} />
            <DeadlineChip task={t} today={today} />
            <span className="inline-flex items-center gap-1">
              · {project ? <ProjectDot p={project} size={8} /> : <Icon.lock size={10} />} {project?.name ?? 'Private'}
            </span>
            {can && open && t.assigneeId !== me.account.id && (
              <button type="button" onClick={() => run({ assigneeId: me.account.id }, `${t.key}: taken by you`)} className="rounded-md px-1.5 py-0.5 font-medium text-indigo-700 hover:bg-indigo-50" data-testid="task-card-take">
                Take it
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
