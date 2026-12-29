/**
 * The mobile shell's rules without a browser (MB1, ADR 0018 §7, D37, D47): the tabs from the enabled modules'
 * `mobile` slots in their order (a personal space — no messenger — gets Tasks second), the tab of an address, the stack
 * under links / redirects / Back / a tab change, when a drag is a swipe and what it does on release (threshold 90 px, axis
 * locked after 8 px), and the search highlight. The screens — `tests/e2e/mobile.spec.ts`.
 */
import { describe, expect, it } from 'vitest';
import { collectSlots } from '../src/slots.ts';
import {
  MOBILE_QUERY,
  MOBILE_STACK_MAX,
  SWIPE_THRESHOLD_PX,
  aroundMatch,
  highlightParts,
  mobileTabs,
  navFrom,
  popNav,
  pushNav,
  replaceNav,
  selectTab,
  swipeAxis,
  swipeOutcome,
  swipeResist,
  tabOf,
  topOf,
} from '../src/mobile.ts';

const View = () => null;
const messenger = { name: 'messenger', slots: { mobile: { tab: { title: 'Chats', icon: 'chat' as const, View, order: 10 } } } };
const tasks = { name: 'tasks', slots: { mobile: { tab: { title: 'Tasks', icon: 'tasks' as const, View, order: 20 } } } };
const wiki = { name: 'wiki', slots: {} };

describe('tabs (D47, D37)', () => {
  it('a team space: Inbox · Chats · Tasks · Search · You — by `order`, whatever the modules’ order', () => {
    const tabs = mobileTabs(collectSlots([tasks, wiki, messenger]).mobile);
    expect(tabs.map((t) => t.key)).toEqual(['inbox', 'messenger', 'tasks', 'search', 'you']);
    expect(tabs.map((t) => t.root)).toEqual(['/inbox', '/m/messenger', '/m/tasks', '/search', '/you']);
  });

  it('a personal space (no messenger): the second tab is Tasks', () => {
    expect(mobileTabs(collectSlots([tasks, wiki]).mobile).map((t) => t.key)).toEqual(['inbox', 'tasks', 'search', 'you']);
  });

  it('a module without the slot has no tab; a disabled module is not passed at all', () => {
    expect(mobileTabs(collectSlots([wiki]).mobile).map((t) => t.key)).toEqual(['inbox', 'search', 'you']);
  });

  it('the switch is below 768 CSS px', () => {
    expect(MOBILE_QUERY).toBe('(max-width: 767px)');
  });
});

describe('the stack', () => {
  const tabs = mobileTabs(collectSlots([messenger, tasks]).mobile);

  it('the tab of an address: its module’s, You for profile / settings, otherwise the first', () => {
    expect(tabOf('/m/messenger/c/1', tabs)).toBe('messenger');
    expect(tabOf('/m/tasks/t/WEB-1?x=1', tabs)).toBe('tasks');
    expect(tabOf('/m/wiki/n/1', tabs)).toBe('inbox');
    expect(tabOf('/people/a1', tabs)).toBe('you');
    expect(tabOf('/settings/members', tabs)).toBe('you');
    expect(tabOf('/search', tabs)).toBe('search');
  });

  it('opened at an address: a root is its tab, anything else a screen on its tab; the space’s root — the first tab', () => {
    expect(navFrom('/inbox', tabs)).toEqual({ tab: 'inbox', stack: [] });
    expect(navFrom('/m/tasks', tabs)).toEqual({ tab: 'tasks', stack: [] });
    expect(navFrom('/m/tasks/', tabs)).toEqual({ tab: 'tasks', stack: [] });
    expect(navFrom('/m/messenger/c/9', tabs)).toEqual({ tab: 'messenger', stack: ['/m/messenger/c/9'] });
    expect(navFrom('/', tabs)).toEqual({ tab: 'inbox', stack: [] });
  });

  it('a link opens above; the same address again does nothing; a tab’s root switches to it with an empty stack', () => {
    let nav = navFrom('/inbox', tabs);
    nav = pushNav(nav, '/m/messenger/c/1', tabs);
    nav = pushNav(nav, '/m/messenger/c/1/t/m9', tabs);
    expect(nav).toEqual({ tab: 'inbox', stack: ['/m/messenger/c/1', '/m/messenger/c/1/t/m9'] });
    expect(topOf(nav, tabs)).toBe('/m/messenger/c/1/t/m9');
    expect(pushNav(nav, '/m/messenger/c/1/t/m9', tabs)).toBe(nav);
    expect(pushNav(nav, '/m/tasks', tabs)).toEqual({ tab: 'tasks', stack: [] });
  });

  it('a redirect replaces the top; Back pops; a tab clears the stack', () => {
    let nav = pushNav(navFrom('/search', tabs), '/m/messenger/go/x', tabs);
    nav = replaceNav(nav, '/m/messenger/c/1?m=x', tabs);
    expect(nav).toEqual({ tab: 'search', stack: ['/m/messenger/c/1?m=x'] });
    expect(popNav(nav)).toEqual({ tab: 'search', stack: [] });
    expect(popNav(popNav(nav))).toEqual({ tab: 'search', stack: [] });
    expect(topOf(popNav(nav), tabs)).toBe('/search');
    expect(replaceNav({ tab: 'inbox', stack: [] }, '/m/tasks/today', tabs)).toEqual({ tab: 'inbox', stack: ['/m/tasks/today'] });
    expect(selectTab('you')).toEqual({ tab: 'you', stack: [] });
  });

  it('the stack is bounded: the oldest screens fall off', () => {
    let nav = navFrom('/inbox', tabs);
    for (let i = 0; i < MOBILE_STACK_MAX + 5; i++) nav = pushNav(nav, `/m/tasks/t/K-${i}`, tabs);
    expect(nav.stack).toHaveLength(MOBILE_STACK_MAX);
    expect(nav.stack.at(-1)).toBe(`/m/tasks/t/K-${MOBILE_STACK_MAX + 4}`);
  });
});

describe('swipes (prototype MobileApp.tsx:514-570)', () => {
  const both = { left: true, right: true };

  it('the axis is decided after 8 px: along — a swipe, across — the scroll', () => {
    expect(swipeAxis(5, 3)).toBeNull();
    expect(swipeAxis(9, 3)).toBe('x');
    expect(swipeAxis(-9, 3)).toBe('x');
    expect(swipeAxis(4, 12)).toBe('y');
    expect(swipeAxis(10, 10)).toBe('y');
  });

  it('released past 90 px: left or right; short of it — back', () => {
    expect(SWIPE_THRESHOLD_PX).toBe(90);
    expect(swipeOutcome(-90, both)).toBe('left');
    expect(swipeOutcome(-89, both)).toBeNull();
    expect(swipeOutcome(120, both)).toBe('right');
    expect(swipeOutcome(60, both)).toBeNull();
  });

  it('a side without an action does nothing and the row follows the finger only a quarter', () => {
    const doneOnly = { left: true, right: false };
    expect(swipeOutcome(200, doneOnly)).toBeNull();
    expect(swipeResist(200, doneOnly)).toBe(50);
    expect(swipeResist(-200, doneOnly)).toBe(-200);
  });
});

describe('search highlight (prototype MobileApp.tsx:614)', () => {
  it('marks every word of the query, case-insensitive, longest first', () => {
    expect(highlightParts('Plan the Launch planning', 'launch plan')).toEqual([
      { text: 'Plan', hit: true },
      { text: ' the ', hit: false },
      { text: 'Launch', hit: true },
      { text: ' ', hit: false },
      { text: 'plan', hit: true },
      { text: 'ning', hit: false },
    ]);
    expect(highlightParts('a+b (c)', '(c)')).toEqual([
      { text: 'a+b ', hit: false },
      { text: '(c)', hit: true },
    ]);
    expect(highlightParts('nothing here', '')).toEqual([{ text: 'nothing here', hit: false }]);
  });

  it('a long text starts near its first match', () => {
    const long = `${'word '.repeat(30)}the renewal of the domain`;
    const cut = aroundMatch(long, 'renewal');
    expect(cut.startsWith('…')).toBe(true);
    expect(cut).toContain('renewal');
    expect(cut.length).toBeLessThan(long.length);
    expect(aroundMatch('renewal first', 'renewal')).toBe('renewal first');
  });
});
