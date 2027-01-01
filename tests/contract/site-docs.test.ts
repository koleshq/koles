/**
 * The documentation of the site (site/docs/) says what the code does: its variables are the server's, its settings start a
 * server, its commands exist, its tools and events are the ones there are. Links and the sitemap: site.test.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import tasks from '@koles/mod-tasks/server';
import { serverConfig } from '@koles/core';
import { describe, expect, it } from 'vitest';
import { TOOLS } from '../../packages/core/kernel/src/mcp/tools.ts';

const root = path.resolve(import.meta.dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const filesOf = (dir: string, ext: string) => (fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]).filter((f) => f.endsWith(ext) && !f.includes('node_modules')).map((f) => path.join(dir, f));
const text = (html: string) => html.replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&');
const pages = filesOf('site/docs', '.html').toSorted();
/** Code blocks: the title of the window and what is in it. */
const blocks = (page: string) => [...read(page).matchAll(/<div class="term-b"><span>([^<]*)<\/span>[\s\S]*?<code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => ({ title: m[1]!, code: text(m[2]!) }));
const every = pages.flatMap((page) => blocks(page).map((b) => ({ page, ...b })));
const terms = (page: string) => [...read(page).matchAll(/<div id="([^"]+)"><dt>[\s\S]*?<\/dt>/g)].map((m) => ({ name: m[1]!, note: text(/<span class="def">([\s\S]*?)<\/span><\/dt>/.exec(m[0])?.[1] ?? '') }));

const NAME = /\b(?:KOLES_[A-Z0-9]+(?:_[A-Z0-9]+)*|POSTGRES_PASSWORD|DATABASE_URL|COMPOSE_PROFILES|COMPOSE_PROJECT_NAME)\b(?![_*])/g;
const names = (s: string) => new Set(s.match(NAME) ?? []);
/** What the server and its Compose files read. KOLES_VERSION in the sources is a constant; as a variable it is of kolesctl's file. */
const source = ['packages/core/kernel/src', 'packages/modules', 'apps/server/src'].flatMap((d) => filesOf(d, '.ts')).filter((f) => !f.includes('/test/')).map(read).join('\n');
const compose = read('docker-compose.yml') + read('packages/cli/templates/docker-compose.yml');
const known = names(`${source}\n${compose}\n${read('.env.example')}`);
/** Not a setting of the server: a token of the reader's own shell. */
const OF_THE_READER = new Set(['KOLES_TOKEN']);

describe('the documentation', () => {
  it('has pages, and the checks below find their code', () => {
    expect(pages).toHaveLength(7);
    expect(every.length).toBeGreaterThan(30);
  });

  it('describes every variable of the server once, and no other', () => {
    const described = terms('site/docs/install/index.html').map((t) => t.name).filter((n) => n !== 'PORT');
    expect(described.length).toBe(new Set(described).size);
    expect(described.toSorted()).toEqual([...known].toSorted());
  });

  it('every variable in its text and code exists', () => {
    const unknown = [...pages, 'README.md', 'site/index.html', 'site/support.html'].flatMap((p) => [...names(text(read(p).replaceAll('</', ' </')))].filter((n) => !known.has(n) && !OF_THE_READER.has(n)).map((n) => `${p}: ${n}`));
    expect(unknown).toEqual([]);
  });

  it('every block of settings starts a server', () => {
    const base = { KOLES_PUBLIC_URL: 'http://localhost:8080', KOLES_AUTH_SECRET: 'a'.repeat(32) };
    const settings = every.filter((b) => b.title === '.env');
    expect(settings.length).toBeGreaterThanOrEqual(4);
    for (const b of settings) expect(() => serverConfig({ ...base, ...parseEnv(b.code) }), b.code).not.toThrow();
  });

  it('a default that .env.example shows is the default the page shows', () => {
    // «NAME=value» of a commented line; the parts below the bundled Compose file are of another set-up
    const example = read('.env.example').split('# ================')[0]!;
    const shown = new Map(terms('site/docs/install/index.html').map((t) => [t.name, t.note]));
    const numbers = [...example.matchAll(/^#(KOLES_\w+)=(\d+|[a-z_,]+|claude-[\w.-]+)$/gm)].filter(([, n]) => !/^KOLES_(?:SMTP_|TRUST_PROXY|S3_BUCKET)/.test(n!));
    expect(numbers.length).toBeGreaterThan(20);
    expect(numbers.filter(([, n, v]) => shown.get(n!) !== v).map(([line]) => line)).toEqual([]);
  });

  it('the quick start is the one of the front page, of the migration pages and of the comparisons', () => {
    const home = /id="c-docker"[\s\S]*?<code>([\s\S]*?)<\/code>/.exec(read('site/index.html'))![1]!;
    const others = ['migrate', 'vs'].flatMap((dir) => filesOf(`site/${dir}`, '/index.html'));
    expect(others.length).toBeGreaterThanOrEqual(12);
    for (const page of ['site/docs/install/index.html', ...others]) expect(blocks(page)[0]?.code, page).toBe(text(home));
  });

  it('commands and flags of kolesctl exist', () => {
    const usage = read('packages/cli/src/main.ts').split('const USAGE = `')[1]!.split('`;')[0]!;
    const used = every.filter((b) => /Terminal|crontab/.test(b.title)).flatMap((b) => b.code.split('\n')).filter((l) => /kolesctl |cli\/src\/main\.ts /.test(l));
    expect(used.length).toBeGreaterThan(10);
    for (const line of used) {
      const [, command, rest] = /(?:kolesctl|main\.ts) (\w+)(.*)/.exec(line)!;
      const about = new RegExp(`^  kolesctl ${command} [\\s\\S]*?(?=^  kolesctl |^--dir)`, 'm').exec(usage)?.[0];
      expect(about, line).toBeDefined();
      for (const flag of rest!.match(/--[a-z-]+/g) ?? []) expect(about, line).toContain(flag);
    }
    const about = /^ {2}kolesctl import [\s\S]*/m.exec(usage)![0];
    for (const { name } of terms('site/docs/import/index.html')) expect(about).toContain(name);
  });

  it('lists the MCP tools with every permission that opens each', () => {
    expect(Object.fromEntries(terms('site/docs/mcp/index.html').map((t) => [t.name, t.note.split(/, | or /)]))).toEqual(Object.fromEntries(Object.entries(TOOLS).map(([name, t]) => [name, t.needs])));
  });

  it('JSON in it is JSON', () => {
    const json = every.filter((b) => /json/i.test(b.title));
    expect(json.length).toBeGreaterThanOrEqual(5);
    for (const b of json) expect(() => JSON.parse(b.code), b.title).not.toThrow();
  });

  it('webhooks: the events there are, and the check of a signature that docs/webhooks.md shows', () => {
    const outgoing = read('packages/core/kernel/src/webhooks/outgoing.ts');
    const core = /CORE_EVENTS = \[([^\]]+)\]/.exec(outgoing)![1]!.match(/[a-z.]+/g)!;
    const page = read('site/docs/webhooks/index.html');
    const listed = [...page.matchAll(/<th scope="row"><code>((?:core|tasks|messenger)\.[a-z.]+)<\/code>/g)].map((m) => m[1]!);
    expect(listed.toSorted()).toEqual([...core, ...Object.keys(tasks.events.publishes)].toSorted());
    const js = every.find((b) => b.title === 'JavaScript')!.code;
    expect(read('docs/webhooks.md')).toContain(js);
  });

  it('every heading and every setting has an address, and a page names itself', () => {
    for (const p of pages) {
      const html = read(p);
      expect(html.match(/<h[23](?! id=)/g)?.length ?? 0, p).toBe(4); // the columns of the footer
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);
      expect(ids.length, p).toBe(new Set(ids).size);
      const url = `https://koles.app/${path.dirname(p).replace(/^site\//, '')}/`;
      expect(html).toContain(`<link rel="canonical" href="${url}">`);
      expect(html).toContain(`<meta property="og:url" content="${url}">`);
    }
  });
});

it('no page of the site sends readers of the docs to the README', () => {
  expect(filesOf('site', '.html').filter((p) => /koles#[a-z]/.test(read(p)))).toEqual([]);
});
