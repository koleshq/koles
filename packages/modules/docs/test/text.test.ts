/** A document between Yjs and Markdown (ADR 0030 §6): nothing is lost on the way, and a change touches only what it changes. */
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { editText, EditRefused, fromMarkdown, hunks, rewrite, toMarkdown } from '../src/format/text.ts';
import { BODY } from '../src/format/extensions.ts';

const both = (...updates: Uint8Array[]) => Y.mergeUpdates(updates);
/** A person types `text` at the end of block `i` of the document, from its state. */
function typed(state: Uint8Array, i: number, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const sv = Y.encodeStateVector(doc);
  let at = doc.getXmlFragment(BODY).get(i) as Y.XmlElement | Y.XmlText;
  while (at instanceof Y.XmlElement) at = at.get(at.length - 1) as Y.XmlElement | Y.XmlText;
  at.insert(at.length, text);
  return Y.encodeStateAsUpdate(doc, sv);
}

const FULL = [
  '# Plan',
  'Some **bold**, *italic*, ~~gone~~ and `code` with a [link](https://koles.app).',
  '- one\n- two\n  - nested',
  '1. first\n2. second',
  '- [ ] open\n- [x] done',
  '> quoted\n>\n> twice',
  '```ts\nconst a = 1 && 2; // <b> &amp; _x_\n```',
  '---',
  'The end.',
].join('\n\n');

describe('Markdown there and back', () => {
  test('everything a document may hold survives', () => {
    expect(toMarkdown(fromMarkdown(FULL))).toBe(FULL);
  });

  test.each([
    ['Q&A & co, a < b > c, snake_case_name', 'Q&A & co, a < b > c, snake_case_name'],
    ['2 \\* 3 \\* 4', '2 \\* 3 \\* 4'],
    ['a <b>tag</b> stays text', 'a &lt;b>tag&lt;/b> stays text'],
    ['&amp;lt; is not a tag', '&amp;lt; is not a tag'],
    ['**bold with `code` in it**', '**bold with `code` in it**'],
    ['````md\n```js\nx\n```\n````', '````md\n```js\nx\n```\n````'],
    ['line one  \nline two', 'line one  \nline two'],
    ['', ''],
    ['\r\nwindows\r\n\r\nlines\r\n', 'windows\n\nlines'],
  ])('%j', (text, out) => {
    const first = toMarkdown(fromMarkdown(text));
    expect(first).toBe(out);
    expect(toMarkdown(fromMarkdown(first)), 'and it stays so').toBe(out);
  });

  test('what the editor cannot show yet is kept in a readable form', () => {
    expect(toMarkdown(fromMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n\nafter'))).toBe('```\n| a | b |\n|---|---|\n| 1 | 2 |\n```\n\nafter');
    expect(toMarkdown(fromMarkdown('see ![the chart](https://x.y/z.png)'))).toBe('see [the chart](https://x.y/z.png)');
  });
});

describe('a change made in Markdown', () => {
  const base = fromMarkdown('# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n\n- one\n- two\n- three');

  test('says what was asked, and the same text changes nothing', () => {
    const next = '# Plan B\n\nFirst paragraph.\n\nA new one.\n\n- zero\n- one\n- three';
    expect(toMarkdown(both(base, rewrite(base, next)))).toBe(next);
    expect([...rewrite(base, toMarkdown(base))]).toEqual([0, 0]);
  });

  test('merges with what a person typed at the same moment: in another block, and in the same one', () => {
    const typing = both(typed(base, 2, ' And typing'), typed(base, 1, ' Typed here.'));
    const api = rewrite(base, '# Plan\n\nFirst short paragraph.\n\nInserted.\n\nSecond paragraph.\n\n- one\n- three');
    const a = toMarkdown(both(base, typing, api));
    expect(a).toBe('# Plan\n\nFirst short paragraph. Typed here.\n\nInserted.\n\nSecond paragraph. And typing\n\n- one\n- three');
    expect(toMarkdown(both(base, api, typing)), 'in either order').toBe(a);
  });

  test('an item of a list is changed without touching its neighbours', () => {
    const typing = typed(base, 3, ' typed'); // in “three”
    expect(toMarkdown(both(base, typing, rewrite(base, '# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n\n- zero\n- one!\n- three')))).toBe(
      '# Plan\n\nFirst paragraph.\n\nSecond paragraph.\n\n- zero\n- one!\n- three typed',
    );
  });

  test('find and replace, and an addition at the end', () => {
    expect(toMarkdown(both(base, editText(base, [{ find: 'First', replace: '**First**' }, { find: 'paragraph', replace: 'part', all: true }], '## Notes\n\nmore')))).toBe(
      '# Plan\n\n**First** part.\n\nSecond part.\n\n- one\n- two\n- three\n\n## Notes\n\nmore',
    );
    expect(() => editText(base, [{ find: 'paragraph', replace: 'x' }], undefined)).toThrow(/2 times/);
    expect(() => editText(base, [{ find: 'nowhere', replace: 'x' }], undefined)).toThrow(EditRefused);
    const empty = fromMarkdown('');
    expect(toMarkdown(both(empty, editText(empty, [], 'hello')))).toBe('hello');
  });

  test('a task list is ticked in place', () => {
    const tasks = fromMarkdown('- [ ] a\n- [ ] b');
    const tick = editText(tasks, [{ find: '- [ ] b', replace: '- [x] b' }], undefined);
    expect(toMarkdown(both(tasks, tick, typed(tasks, 0, ' more')))).toBe('- [ ] a\n- [x] b more');
    expect(tick.length).toBeLessThan(80);
  });

  test('two hundred random rewrites: always the text asked for', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const blocks = ['alpha', '**beta** gamma', '# Head', '- a\n- b', '- b\n- c\n- a', '1. x\n2. y', '> q', '```\ncode\n```', '- [ ] t\n- [x] u', 'delta', '---', '> q\n>\n> r'];
    const doc = () => {
      const out: string[] = [];
      // two lists next to each other are one list in Markdown
      for (let i = rnd(8) + 1; i > 0; i--) {
        const b = blocks[rnd(blocks.length)]!;
        if (!(/^(-|\d|>)/.test(b) && /^(-|\d|>)/.test(out.at(-1) ?? ''))) out.push(b);
      }
      return out.join('\n\n');
    };
    let state = fromMarkdown(doc());
    for (let i = 0; i < 200; i++) {
      const next = doc();
      state = both(state, rewrite(state, next));
      expect(toMarkdown(state)).toBe(next);
    }
  });
});

test('hunks: where two lists differ', () => {
  const h = (a: string, b: string) => hunks([...a], [...b]).map((x) => [x.oldFrom, x.oldTo, x.newFrom, x.newTo]);
  expect(h('abc', 'abc')).toEqual([]);
  expect(h('abcd', 'abXcd')).toEqual([[2, 2, 2, 3]]);
  expect(h('abcde', 'aXcdY')).toEqual([[1, 2, 1, 2], [4, 5, 4, 5]]);
  expect(h('', 'ab')).toEqual([[0, 0, 0, 2]]);
  expect(h('ab', '')).toEqual([[0, 2, 0, 0]]);
});
