/**
 * Module boundaries as a build failure (principles 3 and 4). A plain import scanner — deliberately independent
 * of the TypeScript compiler API, which TS 7 no longer exposes to tools like dependency-cruiser / typescript-eslint.
 *
 *   pnpm lint:boundaries        exit 1 and one line per violation
 *
 * Rules:
 *   1. packages/core/**         never imports a module (by package name or by path)
 *   2. packages/modules/X/**    never imports another module
 *   3. module client + shared   never import server-only code (the module's server.ts, the kernel, pg, pg-boss, drizzle, node:)
 *   4. packages/modules/**      never import the router (`@tanstack/react-router`): a module reaches the URL only through
 *                               `useModulePath()` of @koles/client (ADR 0017 §3)
 *   5. packages/modules/**      never listen to keyboard events on `window` / `document` (`addEventListener('keydown' …)`):
 *                               a module's keys go through `useShortcut()` of @koles/client — scope `pane` acts in the
 *                               focused pane only, so a screen open in two panes does not react twice (ADR 0018 §7)
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;

function* files(dir: string): Generator<string> {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'test' || e.name === 'dist') continue;
      yield* files(p);
    } else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith('.test.ts')) yield p;
  }
}

const rel = (p: string) => path.relative(root, p);
const violations: string[] = [];

function check(file: string, spec: string) {
  const r = rel(file);
  const target = spec.startsWith('.') ? rel(path.resolve(path.dirname(file), spec)) : spec;
  const intoModule = /^@koles\/mod-([a-z]+)/.exec(target)?.[1] ?? /^packages\/modules\/([a-z]+)\//.exec(target)?.[1];

  if (r.startsWith('packages/core/') && intoModule) violations.push(`${r}: core imports module "${spec}" (principle 3)`);

  const own = /^packages\/modules\/([a-z]+)\//.exec(r)?.[1];
  if (own && intoModule && intoModule !== own) violations.push(`${r}: module ${own} imports module ${intoModule} via "${spec}" (principle 4)`);

  if (own && /^@tanstack\/(react-)?router(\/|$)/.test(spec)) violations.push(`${r}: module ${own} imports the router "${spec}" — use useModulePath() from @koles/client (ADR 0017 §3)`);

  if (own && /\/src\/(client|shared)\.tsx?$/.test(r)) {
    const serverOnly = /^(pg|pg-boss|drizzle-orm|@koles\/core|node:)/.test(spec) || /\/src\/server(\.ts)?$/.test(target);
    if (serverOnly) violations.push(`${r}: browser-side file imports server-only "${spec}"`);
  }
}

/** A global keyboard listener: `window.` / `document.` / `globalThis.` / `self.` or a bare `addEventListener('keydown' …)`. */
const GLOBAL_KEYS = /(?:\b(?:window|document|globalThis|self)\s*\.\s*|(?<![.\w$])\s*)addEventListener\s*\(\s*['"`](keydown|keyup|keypress)['"`]/g;

function checkKeys(file: string, src: string) {
  const r = rel(file);
  const own = /^packages\/modules\/([a-z]+)\//.exec(r)?.[1];
  if (!own) return;
  for (const m of src.matchAll(GLOBAL_KEYS)) {
    const line = src.slice(0, m.index).split('\n').length;
    violations.push(`${r}:${line}: module ${own} listens to "${m[1]}" globally — use useShortcut() of @koles/client (ADR 0018 §7)`);
  }
}

let scanned = 0;
for (const dir of ['packages/core', 'packages/modules']) {
  for (const f of files(path.join(root, dir))) {
    scanned++;
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(IMPORT)) check(f, (m[1] ?? m[2] ?? m[3])!);
    checkKeys(f, src);
  }
}

if (violations.length) {
  console.error(violations.join('\n'));
  console.error(`\n${violations.length} boundary violation(s) in ${scanned} files`);
  process.exit(1);
}
console.log(`boundaries ok (${scanned} files)`);
