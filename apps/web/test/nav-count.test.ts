/** The text of a counter on a navigation icon. */
import { expect, it } from 'vitest';
import { navCount } from '../src/nav-count.ts';

it('one digit as it is, then 9+', () => {
  expect([1, 9, 10, 12, 99, 100, 1500].map(navCount)).toEqual(['1', '9', '9+', '9+', '9+', '9+', '9+']);
});
