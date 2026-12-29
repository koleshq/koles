/**
 * The start of a server as a person runs it: Community from `main.ts` with no key, with a rubbish one, and another build
 * that calls `startServer` with a paid module (ADR 0025).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { freshDatabase } from '../../../packages/core/kernel/test/harness.ts';
import { licenseKey } from '../../../packages/core/kernel/test/license-kit.ts';

const root = path.resolve(import.meta.dirname, '../../..');

async function start(entry: string, port: number, env: Record<string, string>) {
  const name = `koles_test_start_${port}`;
  await freshDatabase(name);
  const child = spawn(process.execPath, [path.join(root, entry)], { env: { ...process.env, KOLES_DB_NAME: name, KOLES_DEV: '1', KOLES_SEED: '1', KOLES_ANTHROPIC_API_KEY: '', KOLES_ADMIN_EMAIL: 'alex@acme.test', PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  const exited = new Promise<number | null>((r) => child.once('exit', r));
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    if (await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    out: () => out,
    stop: async () => {
      child.kill('SIGTERM');
      return exited;
    },
  };
}

describe.concurrent('a server starts', () => {
  it('Community: no key, not a word about licenses', async () => {
    const s = await start('apps/server/src/main.ts', 4041, {});
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/hosts \[tasks, messenger\]/);
    expect(s.out()).not.toMatch(/licen[sc]e/i);
  });

  it('a rubbish key: the start goes on, the log says why without the key', async () => {
    const bad = licenseKey(); // signed by a pair this build does not know
    const s = await start('apps/server/src/main.ts', 4042, { KOLES_LICENSE_KEY: bad });
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/KOLES_LICENSE_KEY is not accepted, working without a license/);
    expect(s.out()).not.toContain(bad);
  });

  it('a wrong setting is one line and an exit', async () => {
    const s = await start('apps/server/src/main.ts', 4043, { KOLES_LICENSE_REFRESH: 'maybe' });
    expect(await s.stop()).toBe(1);
    expect(s.out()).toMatch(/^koles: KOLES_LICENSE_REFRESH is 1 or 0/m);
  });

  it('a Pro build adds its module and says how the license stands', async () => {
    const s = await start('tests/pro/server.ts', 4044, {});
    expect(await s.stop()).toBe(0);
    expect(s.out()).toMatch(/hosts \[tasks, messenger, probe_pro\].*license \[community\]/);
  });
});
