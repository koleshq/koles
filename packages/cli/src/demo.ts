/**
 * `kolesctl demo reset`: asks the running demo (KOLES_DEMO=1, ADR 0028) to wipe itself now. The server does the work: it alone can
 * close its door first, and it has the files. Any other database is left as it is: only a demo's has the mark that is looked for.
 */
import { requestReset } from '@koles/core';
import { dbConfigFromEnv } from '@koles/core/db';
import type { Env } from './env.ts';
import { Fail } from './run.ts';

export async function resetDemo(env: Env, say: (line: string) => void, ask: typeof requestReset = requestReset): Promise<void> {
  if (!env.DATABASE_URL && !env.KOLES_DB_ADMIN_URL && !env.KOLES_PG_HOST) throw new Fail('no database is named: set DATABASE_URL (or KOLES_PG_*), give --env-file, or --dir for an installation with Docker Compose', 2);
  let url: string;
  try {
    url = dbConfigFromEnv(undefined, env).adminUrl;
  } catch (e) {
    throw new Fail((e as Error).message, 2);
  }
  say('Asked the demo to start afresh; waiting for it.');
  const answer = await ask(url).catch((e: unknown) => {
    throw new Fail(`the database did not answer: ${(e as Error).message}`);
  });
  if (answer === 'no-demo') throw new Fail('this database is not a demo’s (KOLES_DEMO=1): nothing was touched');
  if (answer === 'no-answer') throw new Fail('the demo has not done it yet: is its server running? The request stays, and is served when it is');
  say('Done: everything the visitors left is gone, and new workspaces are ready.');
}
