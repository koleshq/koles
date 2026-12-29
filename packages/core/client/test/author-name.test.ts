/** Who a message is shown as (ADR 0027): the saved name of an author without an account, never “Former member”. */
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { usePeople } from '../src/discussion/mentions.tsx';
import { OTHER_ID, renderAt, storeOf, testMe } from './render.ts';

vi.mock('react', async (orig) => (await import('./server-react.ts')).serverReact(await orig()));

const SYSTEM = '00000000-0000-4000-8000-000000000001';
const shown = (m: { authorId: string; authorName?: string | null }) => {
  const Who = () => createElement('i', null, usePeople().author(m));
  return renderAt('messenger', createElement(Who), '', storeOf([]), testMe(['messenger']));
};

it('an imported message and a webhook’s carry their own name; a member and one who left are as before', () => {
  expect(shown({ authorId: SYSTEM, authorName: 'Lena Gone' })).toBe('<i>Lena Gone</i>');
  expect(shown({ authorId: SYSTEM, authorName: 'Deploy bot' })).toBe('<i>Deploy bot</i>');
  expect(shown({ authorId: OTHER_ID })).toBe('<i>Bob</i>');
  expect(shown({ authorId: '00000000-0000-4000-8000-00000000dead', authorName: null })).toBe('<i>Former member</i>');
});
