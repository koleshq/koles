/**
 * The shell's parts of the core client without a browser (W2, ADR 0018 §7): the `?` window's list — labelled
 * keys plus the keys a module's dispatcher documents, each row once, a documented source gone with its screen; the
 * `personSections` slot of the enabled modules only; the palette's groups. The screens — `tests/e2e/shell.spec.ts`.
 */
import { describe, expect, it } from 'vitest';
import { ShortcutRegistry } from '../src/workspace/keys.ts';
import { collectSlots, type PersonSection } from '../src/slots.ts';
import { PALETTE_GROUPS } from '../src/palette.ts';

const DOCS = [
  { group: 'Move', keys: 'J / K', label: 'Move the cursor' },
  { group: 'Act', keys: 'Space', label: 'Done / reopen' },
];

describe('the `?` window lists the registry', () => {
  it('labelled keys, then the documented ones with their source; unlabelled dispatchers are not rows', () => {
    const r = new ShortcutRegistry();
    r.register('mod+Backslash', () => true, { label: 'Split', group: 'Tabs & panes' });
    r.register('*', () => false);
    r.document('tasks', DOCS);
    expect(r.list()).toEqual([
      { keys: ['mod+Backslash'], label: 'Split', group: 'Tabs & panes', scope: 'global' },
      { keys: ['J / K'], label: 'Move the cursor', group: 'Move', scope: 'pane', source: 'tasks', display: true },
      { keys: ['Space'], label: 'Done / reopen', group: 'Act', scope: 'pane', source: 'tasks', display: true },
    ]);
  });

  it('two panes of the same screen: its keys are listed once; the rows go with the last of them', () => {
    const r = new ShortcutRegistry();
    const offA = r.document('tasks', DOCS);
    const offB = r.document('tasks', DOCS);
    r.register('mod+z', () => false, { label: 'Undo', group: 'Act' });
    r.register('mod+z', () => false, { label: 'Undo', group: 'Act' });
    expect(r.list()).toHaveLength(3);
    offA();
    expect(r.list()).toHaveLength(3);
    offB();
    expect(r.list().map((e) => e.label)).toEqual(['Undo']);
  });

  it('a documented key is never dispatched', () => {
    const r = new ShortcutRegistry();
    r.document('tasks', [{ group: 'Move', keys: 'j', label: 'Down' }]);
    const ev = { key: 'j', code: 'KeyJ', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: null, defaultPrevented: false, preventDefault() {} };
    expect(r.dispatch(ev, true)).toBe(false);
  });

  it('subscribers hear a source come and go (the open window follows the focused screen)', () => {
    const r = new ShortcutRegistry();
    let n = 0;
    r.subscribe(() => n++);
    const off = r.document('tasks', DOCS);
    off();
    expect(n).toBe(2);
  });
});

const Tasks: PersonSection = () => null;
const Crm: PersonSection = () => null;

describe('personSections (ADR 0018 §7)', () => {
  it('only the modules passed in (the enabled ones) give sections, in their order', () => {
    const all = collectSlots([
      { name: 'tasks', slots: { personSections: [Tasks] } },
      { name: 'wiki' },
      { name: 'crm', slots: { personSections: [Crm] } },
    ]);
    expect(all.personSections.map((s) => s.module)).toEqual(['tasks', 'crm']);
    expect(all.personSections[0]!.Section).toBe(Tasks);
    const withoutTasks = collectSlots([{ name: 'crm', slots: { personSections: [Crm] } }]);
    expect(withoutTasks.personSections.map((s) => s.module)).toEqual(['crm']);
    expect(collectSlots([]).personSections).toEqual([]);
  });
});

describe('palette groups', () => {
  it('people after navigation, the workspace before the commands', () => {
    expect(Object.keys(PALETTE_GROUPS)).toEqual(['recent', 'navigation', 'people', 'search', 'workspace', 'commands', 'ai']);
  });
});
