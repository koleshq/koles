/**
 * docs — module manifest (server). Documents several people write at once (W6, ADR 0030). The text is a collaborative text of the
 * core (`collab`): the core stores the edits, sends them round and checks the rights; this module says what a document is, and
 * translates it to Markdown for search, lists, the API and MCP.
 *
 * Off unless it is named in `KOLES_MODULES`: it is young. What is missing is listed in the ADR.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineModule } from '@koles/core';
import { docCommands } from './commands/docs.ts';
import { docQueries, historyDays } from './history.ts';

historyDays(); // a wrong setting stops the start, not the job of the first night

const PERSON = ['doc.create', 'doc.edit', 'doc.delete'];

export default defineModule({
  name: 'docs',
  version: '0.1.0',
  title: 'Docs',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations'),
  entities: {
    doc: { title: 'Document', searchable: ['text'], serverOnly: ['text'], collab: { settle: 'docs.doc.settle' }, edit: 'doc.edit', undo: { update: 'docs.doc.revert' } },
  },
  permissions: {
    roles: {
      // `doc.manage` — delete and restore documents of other people
      owner: [...PERSON, 'doc.manage'],
      member: PERSON,
      // a guest sees no documents yet: access to one of them comes with the graph's rights
      guest: [],
    },
  },
  commands: docCommands,
  queries: docQueries,
  // every space with the module on, UTC (ADR 0017 §1)
  jobs: { 'purge-versions': { schedule: '47 3 * * *', command: 'docs.doc.purgeVersions' } },
});
