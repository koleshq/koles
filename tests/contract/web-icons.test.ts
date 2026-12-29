/**
 * The web UI draws its icons from one set (`Icon` of @koles/client). This reads the browser's sources and fails on an emoji or a
 * symbol standing in for an icon. Allowed: comments, keys of the keyboard in hints (⌘ ↵ ⌫), and the emoji that are people's own
 * — reactions and statuses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../..');
const SOURCES = ['apps/web/src', 'packages/core/client/src', 'packages/modules/messenger/src', 'packages/modules/tasks/src'];
/** Emoji, dingbats, geometric and technical symbols, the arrows used as buttons. */
const SYMBOL = /[\u2196-\u2199\u21A9\u21AA\u21B3\u21BA\u21BB\u2295-\u2298\u2300-\u23FF\u2460-\u27BF\u27F2\u27F3\u2800-\u28FF\u2913\u2921\u2922\u29C9\u2B00-\u2BFF\uFF0B]|\p{Extended_Pictographic}/gu;
const KEYS = new Set(['⌘', '⌥', '⌃', '⌫']);
/** Files whose emoji are what a person picks or sets. */
const PEOPLE = new Set(['packages/core/client/src/discussion/model.ts', 'packages/modules/messenger/src/client/status.tsx', 'packages/modules/messenger/src/shared.ts', 'packages/modules/messenger/src/seed.ts']);

const files = SOURCES.flatMap((dir) => readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' }).map((f) => path.posix.join(dir, f.split(path.sep).join('/')))).filter((f) => /\.tsx?$/.test(f));
const withoutComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, '')).replace(/(^|\s)\/\/.*$/gm, '$1');

describe('icons', () => {
  it('no emoji or symbol stands in for an icon', () => {
    expect(files.length).toBeGreaterThan(100);
    const found = files
      .filter((f) => !PEOPLE.has(f))
      .flatMap((f) =>
        withoutComments(readFileSync(path.join(root, f), 'utf8'))
          .split('\n')
          .flatMap((line, i) => (line.match(SYMBOL) ?? []).filter((c) => !KEYS.has(c)).map((c) => `${f}:${i + 1} ${c}`)),
      );
    expect(found).toEqual([]);
  });
});
