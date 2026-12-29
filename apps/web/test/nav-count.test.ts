/** The text of a counter on a navigation icon. */
import { expect, it } from 'vitest';
import { countedName, navCount } from '../src/nav-count.ts';

it('one digit as it is, then 9+', () => {
  expect([1, 9, 10, 12, 99, 100, 1500].map(navCount)).toEqual(['1', '9', '9+', '9+', '9+', '9+', '9+']);
});

it('the name of a counted item: the name first, then the exact count; nothing added without one', () => {
  expect(countedName('Messages', 119, '119 unread')).toBe('Messages, 119 unread');
  expect(countedName('Messages', 0, '0 unread')).toBe('Messages');
});
