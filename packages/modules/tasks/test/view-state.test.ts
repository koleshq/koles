/**
 * Pure pieces of the L5b-2 client without a database: the list state in the address (filters / group / sort over a
 * base, "modified"), the quick add's screen defaults, the description checklist, the workflow editor's invariant.
 */
import { describe, expect, it } from 'vitest';
import { descriptionBlocks, inlineMarkdown, setCheckLine } from '../src/domain/checklist.ts';
import { createInput, quickDefaults } from '../src/domain/defaults.ts';
import { parseQuickAdd } from '../src/domain/quickadd.ts';
import { readState, sameState, searchString, writeState, type ListState } from '../src/domain/view-state.ts';
import { removalBlocked, withNewStatus } from '../src/domain/workflow.ts';

const P = '0199a000-0000-7000-8000-000000000001';
const L = '0199a000-0000-7000-8000-00000000000a';
const project: ListState = { query: {}, groupBy: 'status', sortBy: 'manual' };
const view: ListState = { query: { assignees: ['me'], cats: ['todo', 'doing'] }, groupBy: 'status', sortBy: 'priority' };

describe('list state in the address', () => {
  it('a project: only the differences, round trip', () => {
    const s: ListState = { query: { text: 'signup', priorities: ['urgent', 'high'], labels: [L], blocked: true, deadline: 'week' }, groupBy: 'label', sortBy: 'deadline' };
    const search = writeState(s, project);
    expect(search).toEqual({ q: 'signup', pr: 'high,urgent', lb: L, bl: '1', dl: 'week', g: 'label', s: 'deadline' });
    expect(sameState(readState(search, project), s)).toBe(true);
    expect(searchString({ s: 'title', q: 'x' })).toBe('?q=x&s=title');
    expect(writeState(project, project)).toEqual({});
  });
  it('a saved view: its own state is not modified; a changed sort is; an empty key clears its filter', () => {
    expect(sameState(readState({}, view), view)).toBe(true);
    const sorted = readState({ s: 'title' }, view);
    expect(sameState(sorted, view)).toBe(false);
    expect(sorted.query).toEqual({ assignees: ['me'], cats: ['doing', 'todo'] });
    const anyone = readState({ who: '' }, view);
    expect(anyone.query.assignees).toBeUndefined();
    expect(writeState(anyone, view)).toEqual({ who: '' });
  });
  it('a saved view opened in another layout (L5b-3): `l` in the address, and the view is modified', () => {
    const board: ListState = { ...view, layout: 'board' };
    const cal = readState({ l: 'calendar' }, board);
    expect(cal.layout).toBe('calendar');
    expect(sameState(cal, board)).toBe(false);
    expect(writeState(cal, board)).toEqual({ l: 'calendar' });
    expect(readState({ l: 'table' }, board).layout).toBe('board');
    expect(searchString({ s: 'title', l: 'board' })).toBe('?l=board&s=title');
  });
  it('junk in the address is ignored', () => {
    expect(readState({ st: 'todo,nope', g: 'colour', s: 'x', w: 'soon', pj: `none,${P},x` }, project)).toEqual({ query: { cats: ['todo'], projects: [P, 'none'].toSorted() }, groupBy: 'status', sortBy: 'manual' });
  });
});

describe('quick add defaults (C6)', () => {
  const ctx = { today: '2026-09-28', me: 'alex' };
  it('per screen', () => {
    expect(quickDefaults({ kind: 'today' }, ctx)).toEqual({ assigneeId: 'alex', startOn: '2026-09-28', projectId: null });
    expect(quickDefaults({ kind: 'upcoming', day: '2026-10-01' }, ctx)).toEqual({ assigneeId: 'alex', projectId: null, startOn: '2026-10-01' });
    expect(quickDefaults({ kind: 'project', projectId: P }, ctx)).toEqual({ projectId: P });
  });
  it('a view: the scope, then the fields its filter pins', () => {
    expect(quickDefaults({ kind: 'view', scope: P, query: { assignees: ['me'], priorities: ['urgent'], labels: [L], deadline: 'today' } }, ctx)).toEqual({ projectId: P, assigneeId: 'alex', priority: 'urgent', labelIds: [L], dueOn: '2026-09-28' });
    expect(quickDefaults({ kind: 'view', scope: 'all', query: { assignees: ['me', 'none'], projects: ['none'] } }, ctx)).toEqual({ projectId: null });
  });
  it('the line wins; a Deadline or a repeat in the line drops the default When', () => {
    const qa = { today: '2026-09-28', people: [{ id: 'maria', name: 'Maria' }], projects: [], labels: [] };
    const d = quickDefaults({ kind: 'today' }, ctx);
    expect(createInput(parseQuickAdd('Call Ilya thu at 3pm by fri @maria +sales p1', qa), d)).toEqual({
      title: 'Call Ilya',
      projectId: null,
      assigneeId: 'maria',
      startOn: '2026-10-01',
      startTime: '15:00',
      dueOn: '2026-10-02',
      priority: 'urgent',
      newLabels: ['sales'],
    });
    expect(createInput(parseQuickAdd('Pay rent by fri', qa), d)).toEqual({ title: 'Pay rent', projectId: null, assigneeId: 'alex', dueOn: '2026-10-02' });
    expect(createInput(parseQuickAdd('Fix it 3pt', qa), { projectId: P })).toEqual({ title: 'Fix it', projectId: P });
    expect(createInput(parseQuickAdd('Fix it 3pt', qa), { projectId: P }, { development: true })).toEqual({ title: 'Fix it', projectId: P, estimate: 3 });
    expect(createInput(parseQuickAdd('Step', qa), { parentId: 'root', projectId: P })).toEqual({ title: 'Step', parentId: 'root' });
  });
  it('a board column gives its status, a calendar slot its time (L5b-3) — unless the line moves the task elsewhere', () => {
    const qa = { today: '2026-09-28', people: [], projects: [{ id: 'other', key: 'OPS', name: 'Ops' }], labels: [] };
    const col = { projectId: P, statusId: 'review' };
    expect(createInput(parseQuickAdd('Check it', qa), col)).toEqual({ title: 'Check it', projectId: P, statusId: 'review' });
    expect(createInput(parseQuickAdd('Check it #ops', qa), col)).toEqual({ title: 'Check it', projectId: 'other' });
    const slot = { projectId: P, startOn: '2026-10-01', startTime: '14:30' };
    expect(createInput(parseQuickAdd('Call', qa), slot)).toEqual({ title: 'Call', projectId: P, startOn: '2026-10-01', startTime: '14:30' });
    expect(createInput(parseQuickAdd('Call tomorrow', qa), slot)).toEqual({ title: 'Call', projectId: P, startOn: '2026-09-29' });
    expect(createInput(parseQuickAdd('Call by fri', qa), slot)).toEqual({ title: 'Call', projectId: P, dueOn: '2026-10-02' });
  });
});

describe('description checklist', () => {
  const text = 'Intro **bold**\n- [ ] one\n- [x] two\nOutro';
  it('blocks and toggling one line', () => {
    expect(descriptionBlocks(text)).toEqual([
      { kind: 'text', text: 'Intro **bold**' },
      { kind: 'check', line: 1, done: false, text: 'one' },
      { kind: 'check', line: 2, done: true, text: 'two' },
      { kind: 'text', text: 'Outro' },
    ]);
    expect(setCheckLine(text, { line: 1, text: 'one' }, true)).toBe('Intro **bold**\n- [x] one\n- [x] two\nOutro');
    expect(setCheckLine(text, { line: 2, text: 'two' }, false)).toBe('Intro **bold**\n- [ ] one\n- [ ] two\nOutro');
    expect(setCheckLine(text, { line: 2, text: 'two' }, true)).toBe(text); // as it already is
    expect(setCheckLine(text, { line: 0, text: 'Intro **bold**' }, true)).toBeNull(); // not a checklist item
    // lines were added above since: found by its text, and of two alike the one nearest to where it was seen
    expect(setCheckLine('New\nlines\n- [ ] one', { line: 0, text: 'one' }, true)).toBe('New\nlines\n- [x] one');
    expect(setCheckLine('- [ ] same\n- [ ] x\n- [ ] same', { line: 2, text: 'same' }, true)).toBe('- [ ] same\n- [ ] x\n- [x] same');
  });
  it('inline markdown-lite', () => {
    expect(inlineMarkdown('see **this** and `code` at https://x.test/a')).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'bold', text: 'this' },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'code' },
      { kind: 'text', text: ' at ' },
      { kind: 'link', text: 'https://x.test/a', href: 'https://x.test/a' },
    ]);
  });
});

describe('workflow editor', () => {
  const wf = [
    { id: 'a', category: 'todo' as const },
    { id: 'b', category: 'doing' as const },
    { id: 'c', category: 'done' as const },
    { id: 'd', category: 'cancelled' as const },
  ];
  it('the last To do / Done can not go; a new status lands before the closed ones', () => {
    expect(removalBlocked(wf, 'a')).toMatch(/last To do/);
    expect(removalBlocked(wf, 'c')).toMatch(/last Done/);
    expect(removalBlocked(wf, 'b')).toBeNull();
    expect(withNewStatus(wf, { id: 'n', category: 'doing' }).map((s) => s.id)).toEqual(['a', 'b', 'n', 'c', 'd']);
  });
});

/** `~now` / `~next` of a development project with a running and a next cycle. */
const cycleOf = (t: 'current' | 'next') => (t === 'current' ? 'c-now' : 'c-next');

describe('development mode in the address and the quick add (L5d-1)', () => {
  const base = { query: {}, groupBy: 'status' as const, sortBy: 'manual' as const };
  const C = '0199a000-0000-7000-8000-00000000c1c1';
  it('ty / cy / pt round-trip; junk is dropped', () => {
    const state = { ...base, query: { types: ['bug' as const, 'story' as const], cycles: ['current', C], estimate: 'none' as const }, groupBy: 'cycle' as const };
    const search = writeState(state, base);
    expect(search).toEqual({ ty: 'bug,story', cy: `${C},current`, pt: 'none', g: 'cycle' });
    expect(readState(search, base)).toEqual({ ...state, query: { types: ['bug', 'story'], cycles: [C, 'current'], estimate: 'none' } });
    expect(readState({ ty: 'feature,bug', cy: 'someday', pt: 'many' }, base).query).toEqual({ types: ['bug'] });
  });
  it('~now / ~next name the cycle of the development project; ~backlog clears it', () => {
    const qa = { today: '2026-09-28', people: [], projects: [], labels: [] };
    expect(createInput(parseQuickAdd('Fix it ~now 3pt', qa), { projectId: 'P' }, { development: true, cycleOf })).toEqual({ title: 'Fix it', projectId: 'P', estimate: 3, cycleId: 'c-now' });
    expect(createInput(parseQuickAdd('Fix it ~next', qa), { projectId: 'P' }, { development: true, cycleOf })).toEqual({ title: 'Fix it', projectId: 'P', cycleId: 'c-next' });
    expect(createInput(parseQuickAdd('Fix it ~backlog', qa), { projectId: 'P' }, { development: true, cycleOf })).toEqual({ title: 'Fix it', projectId: 'P', cycleId: null });
    // no cycle yet (or not a development project): nothing is set
    expect(createInput(parseQuickAdd('Fix it ~now', qa), { projectId: 'P' }, { development: true, cycleOf: () => undefined })).toEqual({ title: 'Fix it', projectId: 'P' });
  });
});
