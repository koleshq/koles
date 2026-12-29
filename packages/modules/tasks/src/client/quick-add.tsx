/**
 * Quick add (grill C5, C6; prototype tasks/QuickAdd.tsx + lib/quickadd.ts): one line with a live parse — every
 * recognised piece becomes a chip (When + time, Deadline, repeat, @person, #project, +label, priority; story points and
 * ~cycle only in development projects, elsewhere they stay text); a click on a chip puts its text back into the title.
 * Quiet chips preview what the screen adds by itself (`domain/defaults.ts`). Enter creates the task.
 *
 * Several pasted lines become a draft with a checkbox per line and “Create N” — one batch, one Undo. A long sentence
 * offers “Split into tasks”: `/v1/ai/plan` intent `items` with the project in focus → the same draft → applied under
 * the plan's run id (source = ai). Nothing is written before the person confirms. ⌘J opens the inline assistant.
 *
 * Used by every screen's new-task row (`task-input`), the global Q dialog (`quick-add`), and the full view's subtasks.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { Icon as Glyph, aiPlan, useAiEnabled, useInlineAssist, useStore } from '@koles/client';
import { localSplit, looksLikeSeveral, type SplitItem } from '../domain/ai-local.ts';
import { createInput, type QuickDefaults } from '../domain/defaults.ts';
import { formatDay, parseQuickAdd, splitLines, type QuickAddResult, type QuickToken, type TokenKind } from '../domain/quickadd.ts';
import { useList } from './list.tsx';
import type { TasksData } from './model.ts';
import { cx, Floating, Icon, PickList, PRIORITY_NAMES } from './ui.tsx';

const ICON: Record<TokenKind, (p: { size?: number }) => ReactNode> = {
  when: Icon.calendar,
  time: Icon.clock,
  deadline: Icon.flag,
  repeat: Icon.repeat,
  assignee: Icon.user,
  project: Icon.folder,
  priority: Icon.flag,
  label: Icon.tag,
  estimate: Icon.hash,
  cycle: Icon.repeat,
};

/** What a line means here: parsed against the space, development-only tokens kept as text outside development projects. */
export function useQuickParse(data: TasksData, defaults: QuickDefaults) {
  const qctx = useMemo(
    () => ({
      today: data.today,
      people: data.people.map((p) => ({ id: p.id, name: p.name })),
      projects: data.projects.map((p) => ({ id: p.id, key: p.key, name: p.name })),
      labels: data.labels.map((l) => ({ id: l.id, name: l.name })),
    }),
    [data.today, data.people, data.projects, data.labels],
  );
  const parentProject = defaults.parentId ? (data.byId.get(defaults.parentId)?.projectId ?? null) : undefined;
  return (text: string, ignore: readonly string[] = []): { parsed: QuickAddResult; input: Record<string, unknown> & { title: string }; development: boolean } => {
    let parsed = parseQuickAdd(text, qctx, { ignore });
    const projectId = parentProject !== undefined ? parentProject : (parsed.fields.projectId ?? defaults.projectId ?? null);
    const development = !!(projectId && data.projectById.get(projectId)?.development);
    const devOnly = parsed.tokens.filter((t) => t.kind === 'estimate' || t.kind === 'cycle');
    if (!development && devOnly.length) parsed = parseQuickAdd(text, qctx, { ignore: [...ignore, ...devOnly.map((t) => t.text)] });
    // `~now` / `~next` name a cycle of the project the task lands in (L5d)
    return { parsed, input: createInput(parsed, defaults, { development, cycleOf: (token) => data.cycleOf(projectId, token)?.id }), development };
  };
}

interface DraftItem {
  text: string;
  on: boolean;
  /** from the AI plan: its step (the title may be edited) */
  step?: { command: string; input: Record<string, unknown> };
  assigneeId?: string;
  dueOn?: string;
}
interface Draft {
  items: DraftItem[];
  source: 'lines' | 'local' | 'ai';
  runId?: string;
  busy?: boolean;
  note?: string;
}

export function QuickAdd({
  defaults,
  focus = [],
  into,
  placeholder: ownPlaceholder,
  testId = 'task-input',
  autoFocus,
  onDone,
  onCreated,
  variant = 'row',
  templates = true,
}: {
  defaults: QuickDefaults;
  /** ids the AI takes as context (the project new tasks go into) */
  focus?: string[];
  /** the name of the project new tasks go into, for the usual placeholder */
  into?: string;
  /** instead of the usual placeholder */
  placeholder?: string;
  testId?: string;
  autoFocus?: boolean;
  /** after a create (the dialog closes) */
  onDone?: () => void;
  onCreated?: (id: string) => void;
  /** row — a screen's new-task row; dialog — inside the Q dialog; inline — a compact field (subtasks, a day) */
  variant?: 'row' | 'dialog' | 'inline';
  templates?: boolean;
}) {
  const { data, actions } = useList();
  const store = useStore();
  const [v, setV] = useState('');
  const [ignore, setIgnore] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tpl, setTpl] = useState<HTMLElement | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const ai = useAiEnabled();
  const placeholder = ownPlaceholder ?? `New task${into ? ` in ${into}` : ''} — “Call Ilya thu at 3pm by fri @maria p1” · paste a list${ai ? ' · ⌘J for AI' : ''}`;
  const parse = useQuickParse(data, defaults);
  const { parsed, input } = parse(v, ignore);
  const assist = useInlineAssist({ value: v, onReplace: setV, focus, plans: ['breakdown'], fieldRef: ref });
  useEffect(() => () => abort.current?.abort(), []);
  useLayoutEffect(() => {
    if (autoFocus) ref.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const reset = () => {
    abort.current?.abort();
    setV('');
    setIgnore([]);
    setDraft(null);
  };
  const submit = () => {
    if (!parsed.title) return;
    const id = actions.create(input);
    reset();
    onCreated?.(id);
    onDone?.();
  };
  const people = (id: string) => data.personName(id);

  /* ---------------- drafts: pasted lines (local) or a split (AI, local as a fallback) */
  const fromLines = (lines: string[], source: Draft['source']): Draft => ({ source, items: lines.map((text) => ({ text, on: true })) });
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const lines = splitLines(e.clipboardData.getData('text/plain'));
    if (lines.length < 2) return;
    e.preventDefault();
    setDraft(fromLines(lines.slice(0, 100), 'lines'));
  };
  const split = () => {
    const text = v.trim();
    const local = localSplit(text, { today: data.today, people: data.people });
    const localDraft = (note?: string): Draft => ({ source: 'local', note, items: local.map((x: SplitItem) => ({ text: x.title, on: true, assigneeId: x.assigneeId, dueOn: x.dueOn })) });
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setDraft({ ...localDraft(), busy: true });
    // the model gets the pieces one per line (the fake provider makes one task per line); a model may split better
    aiPlan(store, local.length > 1 ? local.map((x) => x.title).join('\n') : text, { intent: 'items', focus }, ac.signal)
      .then((plan) => {
        const steps = plan.steps.filter((s) => s.command === 'tasks.task.create' && typeof s.input.title === 'string');
        if (!steps.length) return setDraft(localDraft(plan.message));
        setDraft({ source: 'ai', runId: plan.runId, items: steps.map((s) => ({ text: s.input.title as string, on: true, step: s, dueOn: s.input.dueOn as string | undefined, assigneeId: s.input.assigneeId as string | undefined })) });
      })
      .catch((err: unknown) => !ac.signal.aborted && setDraft(localDraft(`AI unavailable (${(err as Error).message}) — split locally`)));
  };
  const createDraft = () => {
    if (!draft) return;
    const chosen = draft.items.filter((x) => x.on && x.text.trim());
    if (!chosen.length) return;
    const label = `Created ${chosen.length} task${chosen.length === 1 ? '' : 's'}`;
    if (draft.source === 'ai' && draft.runId) {
      // the plan's steps with the person's titles and the screen's defaults for what the model left out
      const steps = chosen.map((x) => {
        const base = parse(x.text).input;
        const own = { ...x.step!.input, title: x.text.trim() };
        return { command: 'tasks.task.create', input: { ...base, ...own, id: crypto.randomUUID() } };
      });
      void actions.applyAi(draft.runId, steps, label);
    } else {
      actions.createMany(
        chosen.map((x) => {
          const i = parse(x.text).input;
          return { ...i, ...(x.assigneeId && !i.assigneeId && { assigneeId: x.assigneeId }), ...(x.dueOn && !i.dueOn && { dueOn: x.dueOn }) };
        }),
        label,
      );
    }
    reset();
    onDone?.();
  };

  /* ---------------- chips */
  const chips: ReactNode[] = [];
  const when = parsed.tokens.find((t) => t.kind === 'when');
  const time = parsed.tokens.find((t) => t.kind === 'time');
  const chip = (key: string, kind: TokenKind, label: string, raws: string[]) => {
    const I = ICON[kind];
    chips.push(
      <button
        type="button"
        key={key}
        data-token={kind}
        title="Click to keep this as plain text"
        onClick={() => {
          setIgnore([...ignore, ...raws]);
          ref.current?.focus();
        }}
        className="inline-flex h-5 items-center gap-1 rounded-full border border-copper-200 bg-copper-50 px-1.5 text-[11.5px] whitespace-nowrap text-copper-700 hover:line-through"
      >
        <I size={11} /> {label}
      </button>,
    );
  };
  for (const t of parsed.tokens) {
    if (t.kind === 'time' && when) continue; // shown with its day
    if (t.kind === 'when' && time) chip('when', 'when', `${t.label} · ${time.label}`, [t.text, time.text]);
    else if (t.kind === 'cycle' && typeof input.cycleId === 'string') chip(`${t.kind}-${t.start}`, t.kind, `${t.label} · Cycle ${data.cycleById.get(input.cycleId)?.number ?? '?'}`, [t.text]);
    else chip(`${t.kind}-${t.start}`, t.kind, tokenLabel(t, data), [t.text]);
  }
  const has = (k: TokenKind) => parsed.tokens.some((t) => t.kind === k);
  const projectId = (input.projectId as string | null | undefined) ?? null;
  const project = projectId ? data.projectById.get(projectId) : undefined;
  const parent = defaults.parentId ? data.byId.get(defaults.parentId) : undefined;
  const quietChips: ReactNode[] = [];
  if (!has('when') && typeof input.startOn === 'string') quietChips.push(quiet('when', <Icon.calendar size={11} />, `${formatDay(input.startOn, data.today)}${typeof input.startTime === 'string' ? ` · ${input.startTime}` : ''}`));
  const status = typeof input.statusId === 'string' ? project?.statuses.find((s) => s.id === input.statusId) : undefined;
  if (status) quietChips.push(quiet('status', <Icon.check size={11} />, status.name));
  // the Cycle board's cycle (L5d-2)
  if (!has('cycle') && typeof input.cycleId === 'string' && input.cycleId === defaults.cycleId) quietChips.push(quiet('cycle', <Icon.repeat size={11} />, `Cycle ${data.cycleById.get(input.cycleId)?.number ?? '?'}`));
  if (!has('deadline') && typeof input.dueOn === 'string') quietChips.push(quiet('deadline', <Icon.flag size={11} />, `Deadline ${formatDay(input.dueOn, data.today)}`));
  if (data.people.length > 1 && !has('assignee') && !parent) quietChips.push(quiet('assignee', <Icon.user size={11} />, typeof input.assigneeId === 'string' ? `${people(input.assigneeId)}${input.assigneeId === data.me ? ' (you)' : ''}` : 'No assignee'));
  if (!has('priority') && typeof input.priority === 'string' && defaults.priority) quietChips.push(quiet('priority', <Icon.flag size={11} />, PRIORITY_NAMES[defaults.priority]));
  if (parent) quietChips.push(quiet('parent', <Icon.tree size={11} />, `Subtask of ${parent.key || parent.title}`));
  else if (!has('project')) quietChips.push(quiet('project', project ? <Icon.folder size={11} /> : <Icon.lock size={11} />, project ? `in ${project.name}` : 'No project · private to you'));

  const long = looksLikeSeveral(v);
  const showPreview = !draft && (!!v.trim() || variant === 'dialog');
  const inline = variant === 'inline';

  return (
    <div className={cx('shrink-0', variant === 'row' && 'border-b border-zinc-100 px-4 py-1.5')} data-testid={`${testId}-box`}>
      <form
        className={cx('relative flex items-center gap-2 rounded-md border px-2 focus-within:border-copper-300', inline ? 'border-transparent hover:border-zinc-200' : 'border-zinc-200 bg-white')}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Icon.plus size={13} className="text-zinc-400" />
        <input
          ref={ref}
          value={v}
          data-testid={testId}
          aria-label={ownPlaceholder || into ? placeholder : 'New task'}
          onChange={(e) => setV(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (assist.onKeyDown(e)) return;
            if (e.key === 'Enter' && draft) {
              e.preventDefault();
              createDraft();
              return;
            }
            if (e.key === 'Escape') {
              if (v || draft) {
                e.preventDefault();
                e.stopPropagation();
                reset();
              } else if (variant !== 'dialog') (ref.current?.closest('[data-tasks-root]') as HTMLElement | null)?.focus();
            }
          }}
          placeholder={placeholder}
          className={cx('min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400', inline ? 'h-7 text-[13px]' : 'h-8 text-[13px]')}
        />
        {templates && !defaults.parentId && data.templates.length > 0 && !v && (
          <button type="button" title="New task from a template" aria-label="New task from a template" data-testid="quick-add-templates" onClick={(e) => setTpl(tpl ? null : e.currentTarget)} className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900">
            <Icon.stack size={13} />
          </button>
        )}
        {v.trim() && !draft && (
          <button type="submit" className="inline-flex h-6 shrink-0 items-center gap-1 rounded bg-primary px-2 text-[12px] font-medium text-on-primary hover:bg-primary-hover" data-testid="quick-add-submit">
            <Glyph name="enter" size={13} /> Add
          </button>
        )}
        {assist.button}
        {assist.panel}
      </form>
      {tpl && (
        <Floating anchor={tpl} onClose={() => setTpl(null)} width={280} testId="template-picker">
          <PickList
            placeholder="New task from a template…"
            items={data.templates.map((x) => ({ key: x.id, label: x.name, sub: x.subtasks.length ? `${x.subtasks.length} subtasks` : undefined, icon: <Icon.stack size={12} /> }))}
            onPick={(id) => {
              setTpl(null);
              const nid = actions.applyTemplate(id, templateOverrides(defaults));
              onCreated?.(nid);
              onDone?.();
            }}
          />
        </Floating>
      )}
      {showPreview && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px]" data-testid="quick-add-preview">
          {v.trim() && (
            <>
              <span className="text-zinc-400">Will create:</span>
              <span className="max-w-[40ch] truncate font-medium" data-testid="quick-add-title">
                {parsed.title || '—'}
              </span>
            </>
          )}
          {chips}
          {quietChips}
          {ai && long && (
            <button type="button" data-testid="split-ai" onClick={split} className="ml-auto inline-flex h-5 items-center gap-1 rounded-full border border-copper-200 px-1.5 text-[11.5px] text-copper-700 hover:bg-copper-50">
              <Icon.sparkles size={11} /> Split into tasks
            </button>
          )}
        </div>
      )}
      {draft && (
        <div className="mt-1.5 mb-1 rounded-md border border-zinc-200 bg-zinc-50 p-2" data-testid="quick-draft" data-source={draft.source}>
          <div className="flex items-center gap-2 text-[12px] text-zinc-500">
            {draft.source === 'ai' ? <Icon.sparkles size={12} className="text-copper-500" /> : <Icon.stack size={12} />}
            Draft — {draft.items.filter((x) => x.on).length} of {draft.items.length} selected
            {draft.source === 'ai' && <span className="rounded bg-copper-100 px-1 text-[10.5px] text-copper-700">AI</span>}
            {draft.busy && <span className="text-zinc-400">asking AI…</span>}
            {draft.note && <span className="truncate text-zinc-400">{draft.note}</span>}
            <span className="flex-1" />
            <button type="button" onClick={reset} className="rounded p-0.5 text-zinc-400 hover:text-zinc-900" aria-label="Discard the draft" data-testid="quick-draft-discard">
              <Icon.x size={12} />
            </button>
          </div>
          <ul className="mt-1 max-h-64 space-y-0.5 overflow-y-auto">
            {draft.items.map((it, i) => {
              const p = parse(it.text);
              const set = (patch: Partial<DraftItem>) => setDraft({ ...draft, items: draft.items.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
              return (
                <li key={i} className="flex items-center gap-2" data-draft-item={i}>
                  <input type="checkbox" checked={it.on} onChange={() => set({ on: !it.on })} className="accent-copper-600" aria-label={it.text} data-testid="draft-check" />
                  <input value={it.text} onChange={(e) => set({ text: e.target.value })} aria-label="Title" className={cx('h-7 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 text-[13px] outline-none focus:border-zinc-300 focus:bg-white', !it.on && 'text-zinc-400 line-through')} />
                  {p.parsed.tokens.slice(0, 3).map((t) => (
                    <span key={t.start} className="hidden shrink-0 text-[11px] text-copper-600 sm:inline">
                      {tokenLabel(t, data)}
                    </span>
                  ))}
                  {it.assigneeId && !p.parsed.fields.assigneeId && quiet('who', <Icon.user size={11} />, people(it.assigneeId))}
                  {it.dueOn && !p.parsed.fields.dueOn && quiet('due', <Icon.flag size={11} />, formatDay(it.dueOn, data.today))}
                </li>
              );
            })}
          </ul>
          <div className="mt-1.5 flex items-center gap-2">
            <button type="button" onClick={createDraft} data-testid="quick-draft-create" disabled={draft.busy || !draft.items.some((x) => x.on && x.text.trim())} className="inline-flex h-7 items-center rounded-md bg-primary px-2.5 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50">
              Create {draft.items.filter((x) => x.on && x.text.trim()).length}
            </button>
            <span className="text-[11.5px] text-zinc-400">Nothing is created until you confirm · one Undo for all</span>
          </div>
        </div>
      )}
    </div>
  );
}

const quiet = (key: string, icon: ReactNode, text: string) => (
  <span key={key} data-default={key} className="inline-flex h-5 items-center gap-1 rounded-full border border-zinc-200 px-1.5 text-[11.5px] whitespace-nowrap text-zinc-500">
    {icon} {text}
  </span>
);

function tokenLabel(t: QuickToken, data: TasksData): string {
  if (t.kind === 'label' && !data.labels.some((l) => l.name === t.label)) return `${t.label} (new)`;
  return t.label;
}

/** What a template takes from the screen: its project and dates. */
export function templateOverrides(d: QuickDefaults): Record<string, unknown> {
  return { ...(d.projectId !== undefined && { projectId: d.projectId }), ...(d.startOn && { startOn: d.startOn }), ...(d.dueOn && { dueOn: d.dueOn }) };
}

/** Q from anywhere: the same quick add in a small dialog with the screen's defaults. */
export function QuickAddDialog({ defaults, focus, onClose, onCreated }: { defaults: QuickDefaults; focus: string[]; onClose: () => void; onCreated?: (id: string) => void }) {
  return (
    <Floating anchor={null} center onClose={onClose} width={620} testId="quick-add">
      <div className="px-2 pt-1 pb-1.5 text-[12.5px] font-semibold text-zinc-500">New task</div>
      <div className="px-1 pb-1">
        <QuickAdd defaults={defaults} focus={focus} autoFocus variant="dialog" testId="quick-add-input" onDone={onClose} onCreated={onCreated} placeholder="New task — “Call Ilya thu at 3pm by fri @maria +sales p1”" />
      </div>
      <div className="px-2 pt-1 text-[11px] text-zinc-400">↵ adds it · paste several lines for a draft · click a chip to keep its text · Esc closes</div>
    </Floating>
  );
}
