/**
 * OpenAPI 3.1 generated from manifests — commands and queries are the API (ADR 0004, B3) — plus the core's own surface:
 * the space-scoped core commands (from their zod inputs) and the endpoints that are not commands (search, files, AI, batch/undo).
 */
import { z } from 'zod';
import type { ManifestJson } from './export.ts';
import { CORE_COMMANDS } from './spaces.ts';
import { ENDPOINT_ONLY, FILE_COMMANDS } from './files.ts';
import { GRAPH_COMMANDS, PAGE_DEFAULT, PAGE_MAX } from './graph.ts';
import { DISCUSSION_COMMANDS } from './discussion.ts';
import { INBOX_COMMANDS } from './inbox.ts';
import { FIELD_COMMANDS } from './fields.ts';

const jsonSchema = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-2020-12', unrepresentable: 'any', io: 'input' });
const err = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });
const space = { $ref: '#/components/parameters/Space' };

const json = (schema: unknown) => ({ required: true, content: { 'application/json': { schema } } });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const out = (description: string, schema: unknown) => ({ description, content: { 'application/json': { schema } } });
const uuid = { type: 'string', format: 'uuid' };

const relationSchema = obj(
  { id: uuid, type: { type: 'string' }, fromId: uuid, toId: uuid, meta: { type: ['object', 'null'] }, createdBy: uuid, createdAt: { type: 'string', format: 'date-time' } },
  ['id', 'type', 'fromId', 'toId', 'createdBy', 'createdAt'],
);
const entitySchema = obj(
  { id: uuid, type: { type: 'string' }, module: { type: 'string' }, title: { type: 'string' }, state: { type: 'string' }, data: { type: 'object' }, version: { type: 'integer' }, aclRef: { ...uuid, description: 'Root of visibility, when set' } },
  ['id', 'type', 'module', 'title', 'state', 'data', 'version'],
);
const pageOut = out(
  'One page; relations of its entities whose both ends the caller sees',
  obj({ entities: { type: 'array', items: entitySchema }, relations: { type: 'array', items: relationSchema }, next: { type: ['string', 'null'], description: 'Cursor of the next (older) page; null on the last' } }, ['entities', 'relations', 'next']),
);
const readsParams = [
  { name: 'field', in: 'query', required: false, schema: { type: 'string' }, description: 'Only reads that named this field' },
  { name: 'before', in: 'query', required: false, schema: { type: 'string' }, description: 'The previous page’s `next`' },
  { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 } },
];
const readsOut = out(
  'FieldReads',
  obj(
    {
      rows: {
        type: 'array',
        items: obj(
          { id: { type: 'string' }, entityId: { type: 'string', format: 'uuid' }, type: { type: 'string' }, actorId: { type: 'string', format: 'uuid' }, fields: { type: 'array', items: { type: 'string' } }, channel: { type: 'string', enum: ['ui', 'api', 'ai', 'export'] }, at: { type: 'string', format: 'date-time' } },
          ['id', 'entityId', 'type', 'actorId', 'fields', 'channel', 'at'],
        ),
      },
      next: { type: ['string', 'null'] },
    },
    ['rows', 'next'],
  ),
);
const pageParams = (cursor: string) => [
  { name: cursor, in: 'query', required: false, schema: { type: 'string' }, description: 'The `next` of the previous page' },
  { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: PAGE_MAX, default: PAGE_DEFAULT } },
];

const expectedVersion = {
  type: 'integer',
  minimum: 1,
  description: 'The version of the object the change was made from: when a field it changes was changed since, 409 version_conflict with the values now. Omitted — the last write wins.',
};
const commandHeaders = [
  { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } },
  { name: 'If-Match', in: 'header', required: false, schema: { type: 'string', examples: ['"7"'] }, description: 'The same as expectedVersion' },
];
const commandBody = (input: unknown) => ({ required: true, content: { 'application/json': { schema: { type: 'object', properties: { input, expectedVersion }, required: ['input'] } } } });

/** Core endpoints that are not commands (principle 9: the SPA uses exactly these). */
function corePaths() {
  const id = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
  const step = obj({ command: { type: 'string' }, input: { type: 'object' }, expectedVersion }, ['command', 'input']);
  const versions = { type: 'object', additionalProperties: { type: 'integer' }, description: 'The versions of the objects the steps changed, by id' };
  const steps = { type: 'array', items: step, minItems: 1 };
  const focus = { type: 'array', items: uuid, maxItems: 20, description: 'Entities the person has open or selected' };
  const today = { type: 'string', format: 'date', description: 'The caller’s calendar day (date words resolve against it)' };
  const batch = out('Applied as one transaction', obj({ txId: uuid, results: { type: 'array' }, versions, seq: { type: ['integer', 'null'] }, ms: { type: 'number' } }));
  const batchOut = out('Applied as one transaction (or, for a retried txId, the stored result)', obj({ txId: uuid, results: { type: 'array' }, versions, seq: { type: ['integer', 'null'] }, ms: { type: 'number' }, replayed: { type: 'boolean' } }));
  const undone = out(
    'Undone; entities changed by someone since are left and listed',
    obj({ txId: uuid, undoTxId: uuid, undone: { type: 'array', items: obj({ id: uuid, type: { type: 'string' }, title: { type: 'string' } }) }, conflicts: { type: 'array', items: obj({ id: uuid, type: { type: 'string' }, title: { type: 'string' }, reason: { type: 'string' } }) } }),
  );
  const citation = obj(
    { entityId: { ...uuid, description: 'The object to open' }, messageId: { ...uuid, description: 'The cited message' }, type: { type: 'string' }, title: { type: 'string' }, quote: { type: 'string', description: 'The source’s own words' } },
    ['entityId', 'type', 'title', 'quote'],
  );
  const ai = {
    '/v1/ai/plan': {
      post: {
        tags: ['ai'],
        operationId: 'ai.plan',
        summary: 'A plan (draft) for a request: proposed command calls, at most 20. Writes nothing and stores nothing (ADR 0016 §4).',
        parameters: [space],
        requestBody: json(
          obj({
            text: { type: 'string', maxLength: 20000, description: 'The request; with intent extract and one source — a selection inside it' },
            focus,
            intent: { type: 'string', enum: ['auto', 'items', 'breakdown', 'extract'], description: 'extract: action items of the source messages become the plan (ADR 0018 §4)' },
            sources: { type: 'array', items: uuid, minItems: 1, maxItems: 20, description: 'intent extract: the messages to extract from, read in the caller’s rights' },
            today,
          }),
        ),
        responses: {
          '200': out(
            'The plan',
            obj({
              runId: uuid,
              provider: { type: 'string' },
              model: { type: 'string' },
              message: { type: 'string' },
              truncated: { type: 'boolean' },
              steps: { type: 'array', items: obj({ command: { type: 'string' }, input: { type: 'object' }, summary: { type: 'string' } }) },
            }),
          ),
          '400': err('empty request'),
        },
      },
    },
    '/v1/ai/apply': {
      post: {
        tags: ['ai'],
        operationId: 'ai.apply',
        summary: 'Apply the confirmed steps as ONE transaction; each is re-validated and re-checked against the caller’s current rights. Audited source=ai with runId, provider, model.',
        parameters: [space],
        requestBody: json(obj({ runId: uuid, steps: { ...steps, maxItems: 20 } }, ['runId', 'steps'])),
        responses: { '200': batch, '400': err('invalid step or more than 20'), '403': err('a step the caller may not run'), '404': err('a step’s object is gone'), '409': err('already applied, a step failed, or version_conflict: a field it changes was changed since its expectedVersion') },
      },
    },
    '/v1/ai/undo': {
      post: { tags: ['ai'], operationId: 'ai.undo', summary: 'Undo an applied plan as one operation (= POST /v1/undo with txId = runId)', parameters: [space], requestBody: json(obj({ runId: uuid }, ['runId'])), responses: { '200': undone, '404': err('nothing to undo'), '409': err('already undone or the window passed') } },
    },
    '/v1/ai/suggest': {
      post: {
        tags: ['ai'],
        operationId: 'ai.suggest',
        summary: 'Inline assistant: a rewrite of a field’s text. Writes nothing — the field saves it with an ordinary command.',
        parameters: [space],
        requestBody: json(obj({ text: { type: 'string', maxLength: 20000 }, action: { type: 'string', enum: ['rephrase'] }, focus, today }, ['text', 'action'])),
        responses: { '200': out('The suggestion', obj({ text: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } })) },
      },
    },
    '/v1/ai/ask': {
      post: {
        tags: ['ai'],
        operationId: 'ai.ask',
        summary:
          'An answer with citations (ADR 0018 §4). Personal: in the caller’s rights; shared: only what EVERY reader of the scope may read (ADR 0011). Each citation points to a context object; without any the answer is “not found”. Writes nothing — except `@ai` (D52): `{ post: true, discussionId, messageId }` answers the caller’s own `@ai` message for every reader of the discussion and posts the answer as the caller’s message with `source: ai` and a `core.related {kind: ai_answer}` to the question (badge, viewers, citations), once per question — a repeat returns the posted answer (`replayed`).',
        parameters: [space],
        requestBody: json({
          oneOf: [
            obj(
              {
                question: { type: 'string', maxLength: 2000 },
                scope: { ...uuid, description: 'The discussion or object the question is asked in; its readers are the viewers of a shared answer' },
                shared: { type: 'boolean', description: 'The answer is shown to everyone who reads the scope (`@ai` in a channel)' },
                today,
              },
              ['question'],
            ),
            obj(
              {
                post: { type: 'boolean', enum: [true], description: 'Post the answer to the discussion (D52)' },
                discussionId: { ...uuid, description: 'The discussion of the `@ai` message' },
                messageId: { ...uuid, description: 'The caller’s own `@ai` message: its text without `@ai` is the question' },
                thread: { type: 'boolean', description: 'Answer in the thread of a top-level question (a topic of a `threads` channel)' },
                today,
              },
              ['post', 'discussionId', 'messageId'],
            ),
          ],
        }),
        responses: {
          '200': out(
            'The answer',
            obj({
              answer: { type: 'string', description: '`[n]` marks citation n' },
              citations: { type: 'array', items: citation },
              found: { type: 'boolean' },
              source: { type: 'string', description: 'The provider that answered: fake | anthropic (the source badge)' },
              model: { type: 'string' },
              shared: { type: 'boolean' },
              viewers: { type: 'integer' },
              posted: { ...obj({ messageId: uuid, questionId: uuid, parentId: { type: ['string', 'null'], format: 'uuid' } }), description: 'With `post`: the answer’s message' },
              replayed: { type: 'boolean', description: 'With `post`: the question had been answered already — nothing was posted now' },
            }),
          ),
          '400': err('empty question, or shared without a scope; with `post` — a message that does not ask @ai'),
          '403': err('with `post`: the @ai message is someone else’s'),
          '404': err('the scope (or the @ai message) is not readable'),
          '409': err('with `post`: the discussion is read-only'),
        },
      },
    },
    '/v1/ai/catchup': {
      post: {
        tags: ['ai'],
        operationId: 'ai.catchup',
        summary: 'What happened since `since` (or in the last `limit` messages) in a discussion — or every discussion the caller reads — as 3–6 points, each citing its message. Personal context; writes nothing.',
        parameters: [space],
        requestBody: json(obj({ discussionId: uuid, since: { type: 'string', format: 'date-time' }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } })),
        responses: {
          '200': out(
            'The catch-up',
            obj({
              summary: { type: 'string' },
              points: { type: 'array', items: obj({ text: { type: 'string' }, citations: { type: 'array', items: citation } }) },
              citations: { type: 'array', items: citation },
              count: { type: 'integer' },
              source: { type: 'string' },
              model: { type: 'string' },
            }),
          ),
          '404': err('the discussion is not readable'),
        },
      },
    },
    '/v1/ai/tools': { get: { tags: ['ai'], operationId: 'ai.tools', summary: 'The caller’s AI tools: commands of the enabled modules their role may run', parameters: [space], responses: { '200': out('Tools', obj({ provider: { type: 'string' }, tools: { type: 'array' } })) } } },
    '/v1/batch': {
      post: { tags: ['core'], operationId: 'core.batch', summary: 'Run several commands as one transaction, undoable as one (ADR 0016 §4)', parameters: [space], requestBody: json(obj({ txId: { ...uuid, description: 'The client’s transaction id (ADR 0017 §4): a retry of the same txId by the same person returns the first result with replayed: true' }, steps: { ...steps, maxItems: 100 } }, ['steps'])), responses: { '200': batchOut, '400': err('invalid step'), '403': err('forbidden step'), '409': err('the txId belongs to another transaction, a step failed, or version_conflict: a field it changes was changed since its expectedVersion (details.details: the values now)') } },
    },
    '/v1/undo': {
      post: { tags: ['core'], operationId: 'core.undo', summary: 'Undo a command transaction (a batch or an applied AI plan) as one operation, within the undo window', parameters: [space], requestBody: json(obj({ txId: uuid }, ['txId'])), responses: { '200': undone, '404': err('nothing to undo'), '409': err('already undone or the window passed') } },
    },
  };
  return {
    ...ai,
    '/v1/me/time-zone': {
      put: {
        tags: ['core'],
        operationId: 'core.account.setTimeZone',
        summary: 'Set the caller’s time zone (ADR 0017 §2): an IANA name, stored canonical; jobs use it for the person’s “today”. No space header — it is the account’s.',
        requestBody: json(obj({ timeZone: { type: 'string', examples: ['Europe/Moscow'] } }, ['timeZone'])),
        responses: { '200': out('Stored', obj({ timeZone: { type: 'string' } })), '400': err('not an IANA time zone name (offsets like +03:00 are refused)'), '401': err('sign in first') },
      },
    },
    '/v1/join': {
      post: {
        tags: ['core'],
        operationId: 'core.join.request',
        summary:
          'Join a team space through your mail domain (ADR 0012 §4): at once when its policy is auto, otherwise a request its owners and admins approve (each gets an inbox item). Asking again adds nothing. No space header — the space is named by its id from `domainSpaces` of GET /v1/me.',
        requestBody: json(obj({ spaceId: uuid }, ['spaceId'])),
        responses: {
          '200': out('Joined or requested', obj({ result: obj({ status: { type: 'string', enum: ['member', 'pending', 'declined'] }, slug: { type: 'string' }, name: { type: 'string' }, id: { ...uuid, description: 'The request' } }, ['status']) })),
          '401': err('sign in first'),
          '404': err('no such space — also for one your verified address may not join by its domain: the answer never tells whether it exists'),
        },
      },
    },
    '/v1/search': {
      get: {
        tags: ['core'],
        operationId: 'core.search',
        summary: 'Full-text search over the entities of the space the caller may read (ADR 0016 §2)',
        parameters: [
          space,
          { name: 'q', in: 'query', required: true, schema: { type: 'string', maxLength: 200 } },
          { name: 'types', in: 'query', required: false, description: 'Comma-separated entity types, e.g. core.message,core.file', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
        ],
        responses: {
          '200': {
            description: 'Hits, best first',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    ms: { type: 'number' },
                    results: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { id: { type: 'string' }, type: { type: 'string' }, module: { type: 'string' }, title: { type: 'string' }, snippet: { type: ['string', 'null'] }, updatedAt: { type: 'string', format: 'date-time' } },
                      },
                    },
                  },
                },
              },
            },
          },
          '403': err('not a member of the space'),
        },
      },
    },
    '/v1/entities/page': {
      get: {
        tags: ['core'],
        operationId: 'core.entity.page',
        summary: 'A page of entities the caller may read, newest first by (created_at, id) — the history of a lazy type, the children of a root of visibility, a thread (ADR 0018 §1)',
        parameters: [
          space,
          { name: 'type', in: 'query', required: false, schema: { type: 'string' }, description: 'Entity type, e.g. core.message' },
          { name: 'aclRef', in: 'query', required: false, schema: uuid, description: 'Children of this root of visibility (an entity that has a root itself stands for that root)' },
          { name: 'parent', in: 'query', required: false, schema: uuid, description: 'Entities whose snapshot data.parentId is this id' },
          ...pageParams('before'),
        ],
        responses: { '200': pageOut, '400': err('none of type, aclRef, parent; a bad cursor or limit'), '403': err('not a member of the space') },
      },
    },
    '/v1/entities': {
      get: {
        tags: ['core'],
        operationId: 'core.entity.owned',
        summary: 'The objects a person owns (core.entity.owner_id) that the caller may read, newest first — e.g. to hand work over (ADR 0018 §1)',
        parameters: [space, { name: 'owner', in: 'query', required: true, schema: uuid }, { name: 'type', in: 'query', required: false, schema: { type: 'string' } }, ...pageParams('cursor')],
        responses: { '200': pageOut, '400': err('no owner; a bad cursor or limit'), '403': err('not a member of the space') },
      },
    },
    '/v1/entities/{id}/restricted': {
      get: {
        tags: ['core'],
        operationId: 'core.entity.restricted',
        summary:
          'The restricted fields of one entity (ADR 0014, ADR 0018 §5) — never streamed, read only here, by whoever sees the entity and is in the audience of the class; each read is audited (core.field.read, channel ui with `x-koles-source: ui`, else api)',
        parameters: [space, { name: 'id', in: 'path', required: true, schema: uuid }, { name: 'fields', in: 'query', required: false, schema: { type: 'string' }, description: 'Comma-separated restricted fields; none — all of the type' }],
        responses: {
          '200': out('RestrictedFields', obj({ id: uuid, type: { type: 'string' }, fields: { type: 'object', description: 'Field → value; a field the object does not hold is absent' } }, ['id', 'type', 'fields'])),
          '400': err('a field that is not restricted for this type'),
          '403': err('not in the audience of the class, or not a member of the space'),
          '404': err('no such entity, or not visible to the caller'),
        },
      },
    },
    '/v1/entities/{id}/reads': {
      get: {
        tags: ['core'],
        operationId: 'core.entity.reads',
        summary:
          'The audit of reads of the restricted fields of one object and of the objects seen through it (ADR 0021), newest first: who, which fields, when, through what — never a value. Owners and admins, or whoever holds the type’s `readAudit` action; not the subject as such. Not itself audited',
        parameters: [space, { name: 'id', in: 'path', required: true, schema: uuid }, ...readsParams],
        responses: { '200': readsOut, '400': err('a bad field, cursor or limit'), '403': err('may not read the audit of this object, a guest, or not a member'), '404': err('no such object, or not visible to the caller') },
      },
    },
    '/v1/reads': {
      get: {
        tags: ['core'],
        operationId: 'core.reads',
        summary: 'The audit of reads of restricted fields in the space (ADR 0021), newest first — of the types the caller may audit (owners and admins: all)',
        parameters: [space, { name: 'types', in: 'query', required: false, schema: { type: 'string' }, description: 'Comma-separated `<module>.<type>`' }, ...readsParams],
        responses: { '200': readsOut, '400': err('a bad type, field, cursor or limit'), '403': err('may audit no type here, a guest, or not a member') },
      },
    },
    '/v1/messages/{id}/revisions': {
      get: {
        tags: ['core'],
        operationId: 'core.message.revisions',
        summary: 'The earlier texts of an edited message, newest first — for whoever sees the message (ADR 0018 §2)',
        parameters: [space, { name: 'id', in: 'path', required: true, schema: uuid }],
        responses: {
          '200': out('Revisions', obj({ revisions: { type: 'array', items: obj({ rev: { type: 'integer' }, body: { type: 'string' }, editedAt: { type: 'string', format: 'date-time' } }, ['rev', 'body', 'editedAt']) } }, ['revisions'])),
          '404': err('no such message, a deleted one, or not visible to the caller'),
        },
      },
    },
    '/v1/inbox/signals': {
      get: {
        tags: ['core'],
        operationId: 'core.inbox.signals',
        summary: 'How often each producer’s inbox items were “not for me” in this space, by kind (withdrawn ones subtracted) — owners and admins (ADR 0018 §3)',
        parameters: [space],
        responses: {
          '200': out('InboxSignals', obj({ signals: { type: 'array', items: obj({ group: { type: 'string' }, kind: { type: 'string' }, notForMe: { type: 'integer' } }, ['group', 'kind', 'notForMe']) } }, ['signals'])),
          '403': err('not an owner or admin of the space'),
        },
      },
    },
    '/v1/files': {
      post: {
        tags: ['core'],
        operationId: 'core.file.upload',
        summary: 'Upload a file and attach it to an entity (ADR 0016 §1). The body is the file, streamed; runs core.file.create.',
        parameters: [
          space,
          { name: 'parent', in: 'query', required: true, schema: { type: 'string', format: 'uuid' }, description: 'The entity the file is attached to; the caller needs its edit right' },
          { name: 'name', in: 'query', required: true, schema: { type: 'string', maxLength: 255 } },
          { name: 'Content-Type', in: 'header', required: false, schema: { type: 'string' }, description: 'The file type; a malformed one is stored as application/octet-stream' },
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } },
        ],
        requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        responses: {
          '201': {
            description: 'Registered',
            content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, size: { type: 'integer' }, sha256: { type: 'string' }, seq: { type: ['integer', 'null'] } } } } },
          },
          '403': err('no right to change the parent entity'),
          '404': err('no such parent, or the caller cannot read it'),
          '413': err('file_too_large (per-file limit) or quota_exceeded (space quota)'),
        },
      },
    },
    '/v1/files/usage': {
      get: {
        tags: ['core'],
        operationId: 'core.file.usage',
        summary: 'Bytes the space uses, its quota and the per-file limit',
        parameters: [space],
        responses: { '200': { description: 'OK', content: { 'application/json': { schema: { type: 'object', properties: { usedBytes: { type: 'integer' }, quotaBytes: { type: 'integer' }, maxBytes: { type: 'integer' } } } } } } },
      },
    },
    '/v1/files/{id}': {
      get: {
        tags: ['core'],
        operationId: 'core.file.download',
        summary: 'The file bytes, with the parent entity’s read rights. No space header: the space is the file’s own.',
        parameters: [
          id,
          { name: 'download', in: 'query', required: false, schema: { type: 'string', enum: ['1'] }, description: 'Content-Disposition: attachment (default for everything but raster images and PDF)' },
          { name: 'account', in: 'query', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Which signed-in account of the device reads' },
          { name: 'Range', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'The bytes; X-Content-Type-Options: nosniff', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
          '206': { description: 'A byte range' },
          '401': err('not signed in'),
          '404': err('no such file, another space’s file, or no read right on its parent'),
          '416': { description: 'Range not satisfiable' },
        },
      },
    },
  };
}

/** `shown` — which core commands the reader may run; absent: all. The caller narrows the manifests the same way (`GET /v1/openapi.json`). */
export function openapi(manifests: ManifestJson[], shown: (command: string) => boolean = () => true) {
  const paths: Record<string, unknown> = {};
  const ok = { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } };
  for (const m of manifests) {
    for (const [name, c] of Object.entries(m.commands)) {
      if (c.system) continue; // run only by the system actor (ADR 0017 §1): not part of the public API
      paths[`/v1/commands/${name}`] = {
        post: {
          tags: [m.name],
          operationId: name,
          summary: c.description,
          'x-koles-action': c.action,
          parameters: commandHeaders,
          requestBody: commandBody(c.input),
          responses: { '200': ok, '400': { description: 'invalid input' }, ...(m.license && { '402': err('license_required: the module is read-only without a license') }), '403': { description: 'forbidden' }, '409': err('module disabled / conflict / version_conflict') },
        },
      };
    }
    for (const [name, q] of Object.entries(m.queries)) {
      paths[`/v1/queries/${name}`] = {
        post: {
          tags: [m.name],
          operationId: name,
          summary: q.description,
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { input: q.input }, required: ['input'] } } } },
          responses: { '200': ok },
        },
      };
    }
  }
  // Core commands a space member calls through /v1/commands (space invites, membership, files, relations, discussions, inbox).
  for (const [name, c] of Object.entries({ ...CORE_COMMANDS, ...FILE_COMMANDS, ...GRAPH_COMMANDS, ...DISCUSSION_COMMANDS, ...INBOX_COMMANDS, ...FIELD_COMMANDS })) {
    if (c.scope !== 'space' || ENDPOINT_ONLY.has(name) || !shown(name)) continue;
    paths[`/v1/commands/${name}`] = {
      post: {
        tags: ['core'],
        operationId: name,
        summary: c.description,
        'x-koles-roles': c.roles,
        parameters: [space, ...commandHeaders],
        requestBody: commandBody(jsonSchema(c.input)),
        responses: { '200': ok, '400': err('invalid input'), '403': err('forbidden'), '404': err('not found'), '409': err('conflict / version_conflict'), '413': err('quota_exceeded') },
      },
    };
  }
  Object.assign(paths, corePaths());
  return {
    openapi: '3.1.0',
    info: { title: 'Koles API', version: '0.0.1', description: 'Generated from module manifests. Every write is a command.' },
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      parameters: { Space: { name: 'x-koles-space', in: 'header', required: true, schema: { type: 'string' }, description: 'The space slug (ADR 0012 §6)' } },
      schemas: { Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} } } } } },
    },
    security: [{ bearer: [] }],
    paths,
  };
}
