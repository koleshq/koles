/** Slack's formats → our markup (ADR 0027). */
import { describe, expect, it } from 'vitest';
import { attachmentText, blocksText, emojiOf, mrkdwn } from '../src/slack/markup.ts';
import { HOOK_BODY_MAX } from '../src/webhooks/incoming.ts';

describe('mrkdwn', () => {
  const refs = { user: (id: string) => ({ U1: 'Ann Lee' })[id], channel: (id: string) => ({ C1: 'general' })[id] };
  it.each([
    ['*bold* and ~gone~ and _it_', '**bold** and ~~gone~~ and _it_'],
    ['2*3*4 and a * b * c', '2*3*4 and a * b * c'],
    ['<https://a.example/x|the docs>', '[the docs](https://a.example/x)'],
    ['<https://a.example/x>', 'https://a.example/x'],
    ['*<https://a.example/a_b*c|x>*', '**[x](https://a.example/a_b*c)**'],
    ['<https://a.example/?a=1&amp;b=(2)|x>', '[x](https://a.example/?a=1&b=%282%29)'],
    ['<mailto:a@b.example|a@b.example>', 'a@b.example'],
    ['hi <@U1>, see <#C1|old>', 'hi @Ann Lee, see #general'],
    ['<@U9|bob> <@U8>', '@bob @U8'],
    ['<!here> <!subteam^S1|@devs> <!date^1^{date}|1 Jan>', '@here @devs 1 Jan'],
    ['1 &lt; 2 &amp;&amp; 3 &gt; 2', '1 < 2 && 3 > 2'],
    ['`*a* <https://x.example>`', '`*a* https://x.example`'],
    ['see ```if (a &lt; b) {}``` ok', 'see \n```\nif (a < b) {}\n```\n ok'],
    ['<javascript:alert(1)|click>', 'click'],
  ])('%s', (from, to) => expect(mrkdwn(from, refs)).toBe(to));

  it('counts the links it keeps', () => {
    const seen: string[] = [];
    mrkdwn('<https://a.example|x> <https://b.example> <mailto:a@b.example>', { onLink: (u) => seen.push(u) });
    expect(seen).toEqual(['https://a.example', 'https://b.example']);
  });
});

it('blocks: a subset, the rest is named', () => {
  const r = blocksText([
    { type: 'header', text: { type: 'plain_text', text: 'Deploy *done*' } },
    { type: 'section', text: { type: 'mrkdwn', text: '*api* is up' }, fields: [{ type: 'mrkdwn', text: '*Env*\nprod' }] },
    { type: 'divider' },
    { type: 'context', elements: [{ type: 'mrkdwn', text: 'by _ci_' }, { type: 'plain_text', text: 'now' }] },
    { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open' }, url: 'https://ci.example/1' }, { type: 'button', text: { type: 'plain_text', text: 'Approve' } }] },
    { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'so ', style: { bold: true } }, { type: 'emoji', name: 'tada' }] }, { type: 'rich_text_list', style: 'ordered', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }] }] },
    { type: 'input' },
  ]);
  expect(r).toEqual({ text: '**Deploy *done***\n**api** is up\n**Env**\nprod\n———\nby _ci_ · now\n[Open](https://ci.example/1)\n**so** 🎉\n1. one', skipped: ['input'] });
});

// one request of an incoming webhook is up to 256 KB, and everybody waits for the one event loop. A quadratic pattern takes tens of
// seconds on these; the limit is far above what a slow machine needs for a linear one
describe('the worst a request can hold is converted at once', () => {
  const N = HOOK_BODY_MAX;
  const run = (c: string) => `a${c.repeat(N)}a`;
  const styledText = (text: string) => () => blocksText([{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text, style: { bold: true } }] }] }]).text;
  const fill = (s: string) => s.repeat(Math.ceil(N / s.length));
  it.each<[string, () => string]>([
    ['spaces inside a styled run', styledText(run(' '))],
    ['line breaks inside a styled run', styledText(run('\n'))],
    ['spaces inside a title', () => attachmentText({ title: run(' ') }).text],
    ...[' ', '\n', '\t', '*', '~', '`', '<', '>', '|', '&', '\r', '\u0000', '*a', ' *a ', '~a ', '`a', '```', '```a```', '``` ', '<a', '<a|', '<@', '\n ', ' \n', '*a b', '> '].map((s): [string, () => string] => [`mrkdwn: ${JSON.stringify(s)} again and again`, () => mrkdwn(`a${fill(s)}a`)]),
  ])('%s', (_name, convert) => {
    const at = performance.now();
    convert();
    expect(performance.now() - at).toBeLessThan(1000);
  });

  it('and nothing of it is lost: the marks stand at the text, the spaces outside', () => {
    expect(styledText(' \n a  b \n ')()).toBe(' \n **a  b** \n ');
    expect(mrkdwn('\n\n a \n\nb\n\n')).toBe(' a \n\nb');
    expect(mrkdwn('\n\n')).toBe('');
    expect(mrkdwn('```a```\n```b```x')).toBe('```\na\n```\n```\nb\n```\nx');
  });
});

it('attachments and emoji', () => {
  expect(attachmentText({ pretext: 'New', title: 'Bug', title_link: 'https://t.example/1', text: 'It *broke*', fields: [{ title: 'Prio', value: 'High' }] }).text).toBe('New\n> [Bug](https://t.example/1)\n> It **broke**\n> **Prio**: High');
  expect(attachmentText({ fallback: 'plain' }).text).toBe('plain');
  expect([emojiOf('+1::skin-tone-3'), emojiOf('partyparrot'), emojiOf('constructor')]).toEqual(['👍', ':partyparrot:', ':constructor:']);
});
