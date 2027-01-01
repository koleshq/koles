/**
 * The database goes away and comes back while people have the app open (docs/concurrent-edits.md): every page recovers by
 * itself, the one whose connection broke meanwhile too, and a text saved during the outage is not thrown away.
 */
import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, entityData, freshKey, openProject, row, syncedData } from './tasks-helpers.ts';

const pg = createRequire(new URL('../../packages/core/kernel/package.json', import.meta.url))('pg') as { Client: new (o: { connectionString: string }) => { connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void> } };
const stack = Number(process.env.KOLES_E2E_STACK ?? 0);
const DB = stack ? `koles_e2e_${stack}` : 'koles_e2e'; // scripts/e2e-server.sh

/** This stack's database refuses connections and drops the ones there are; the cluster and the other databases stay. */
async function away(yes: boolean) {
  const c = new pg.Client({ connectionString: `postgres://postgres@localhost:${process.env.KOLES_PG_PORT ?? '54329'}/postgres` });
  await c.connect();
  await c.query(`alter database ${DB} with allow_connections ${yes ? 'false' : 'true'}`);
  if (yes) await c.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${DB}'`);
  await c.end();
}
test.afterEach(() => away(false)); // whatever happened: the next files need it

test('the database is away for a while', async ({ browser }) => {
  const { page: alex } = await newSession(browser, EMAIL.Alex);
  const { page: maria } = await newSession(browser, EMAIL.Maria);
  const KEY = freshKey('O');
  const project = crypto.randomUUID();
  const id = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Outage ${KEY}`, key: KEY, preset: 'simple' });
  await command(alex, 'tasks.task.create', { id, title: 'Before', projectId: project, description: 'old' });
  for (const p of [alex, maria]) {
    await syncedData(p, id);
    await openProject(p, KEY);
    await expect(p.getByTestId('conn')).toHaveText('online');
  }
  await row(alex, 'Before').getByTestId('row-key').click();
  await alex.getByTestId('task-description').click();

  await away(true);
  await maria.evaluate(() => (window as unknown as { __koles: { drop(): void } }).__koles.drop()); // her network blinks meanwhile
  await alex.getByTestId('task-description-input').fill('Written during the outage');
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect(alex.getByTestId('edit-conflict')).toContainText('could not be saved');
  await maria.waitForTimeout(1500); // a few refused attempts
  await expect(row(maria, 'Before')).toBeVisible();
  await expect(maria.getByText('Failed to start')).toHaveCount(0);
  await away(false);

  await expect(maria.getByTestId('conn')).toHaveText('online', { timeout: 20_000 });
  await expect(async () => {
    if (await alex.getByTestId('edit-conflict').count()) await alex.getByTestId('conflict-keep').click();
    await expect.poll(async () => (await entityData<{ description: string }>(maria, id))?.description, { timeout: 2000 }).toBe('Written during the outage');
  }).toPass({ timeout: 30_000 });
  await expect(alex.getByTestId('edit-conflict')).toHaveCount(0);
});
