/** One release, one number: what the server says of itself, what the MCP registry, the site's catalogue and its front page are told. */
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { KOLES_VERSION } from '../src/index.ts';
import { readUi, uriOf } from '../src/mcp/ui.ts';

const root = path.resolve(import.meta.dirname, '../../../..');
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

it('server.json names this version and its image', () => {
  const server = json('server.json');
  expect([server.version, server.packages[0].identifier]).toEqual([KOLES_VERSION, `ghcr.io/koleshq/koles:v${KOLES_VERSION}`]);
});

it('the catalogue of the site names this version, and links only what exists before it is out', () => {
  const [entry] = json('site/.well-known/ai-catalog.json').entries;
  const meta = entry.extensions['https://ai-catalog.org/extensions/metadata'];
  expect([entry.version, entry.data.version]).toEqual([KOLES_VERSION, KOLES_VERSION]);
  expect([meta.releaseUrl, meta.dockerImage]).toEqual(['https://github.com/koleshq/koles/releases/latest', 'ghcr.io/koleshq/koles:latest']);
});

it('the front page of the site says which version this is', () => {
  const page = fs.readFileSync(path.join(root, 'site/index.html'), 'utf8');
  expect(/early software, version (\d+\.\d+)\./.exec(page)?.[1]).toBe(KOLES_VERSION.split('.').slice(0, 2).join('.'));
});

it('a widget tells its host the same version', () => {
  expect(JSON.stringify(readUi(uriOf('task'), 'https://koles.example.com'))).toContain(`version: '${KOLES_VERSION}'`);
});

it('an exact release named on the site, as an example to copy, is this one: an older one would be a step back', () => {
  const pages = (fs.readdirSync(path.join(root, 'site'), { recursive: true }) as string[]).filter((f) => f.endsWith('.html'));
  const named = pages.flatMap((f) => [...fs.readFileSync(path.join(root, 'site', f), 'utf8').matchAll(/koleshq\/koles:v(\d+\.\d+\.\d+)/g)].map((m) => `${f} ${m[1]}`));
  expect(named.length).toBeGreaterThan(0);
  expect(named.filter((n) => !n.endsWith(` ${KOLES_VERSION}`))).toEqual([]);
});
