/** One release, one number: what the server says of itself, what the MCP registry and the site's catalogue are told. */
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

it('a widget tells its host the same version', () => {
  expect(JSON.stringify(readUi(uriOf('task'), 'https://koles.example.com'))).toContain(`version: '${KOLES_VERSION}'`);
});
