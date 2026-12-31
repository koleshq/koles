# Two people change the same thing

Every object has a `version`: it grows by one with each change. A client that says which version its change was made from cannot
overwrite somebody else's work without noticing.

## In the app

- A description or a title you have open follows the other person's save until you type. Your caret stays where it was.
- What you typed is never replaced. If the text was changed meanwhile, both are there: **Keep my text**, **Take theirs**, **View the
  difference**. Nothing is saved until you choose. The choice waits for you, also after a reload or a time offline.
- Ticking a checklist item, putting a label on and following a task send only that. Two people doing it at the same moment both
  succeed.
- Fields picked from a list (status, assignee, priority, dates) are not asked about: the last choice stays, and Activity shows both.

## In the API

`GET /v1/entities/:id` returns the object with its `version`, and the same number as `ETag`. Send it back with the change:

```http
POST /v1/commands/tasks.task.update
If-Match: "7"
Content-Type: application/json

{ "input": { "id": "5b0c…", "description": "…" } }
```

`"expectedVersion": 7` next to `input` in the body says the same. In `POST /v1/batch` each step has its own `expectedVersion`:

```json
{ "txId": "…", "steps": [{ "command": "tasks.task.update", "input": { "id": "5b0c…", "description": "…" }, "expectedVersion": 7 }] }
```

The version is of the object the command names: `id` of its input, or the object the command is about. The answer has the new one:
`version` for a command, `versions` by object id for a batch.

### When it is refused

`409` with the code `version_conflict`, and nothing is changed; a batch is refused whole.

```json
{
  "error": {
    "code": "version_conflict",
    "message": "…",
    "details": {
      "id": "5b0c…",
      "type": "tasks.task",
      "expectedVersion": 7,
      "currentVersion": 9,
      "fields": ["description"],
      "current": { "description": "the text as it is now" }
    }
  }
}
```

In a batch this is in `error.details.details`, next to `error.details.step`, the number of the step from 0. Put your change into
`current`, send it with `currentVersion`. A field the caller may not read is not named.

### What counts as a conflict

- **Only the fields the command changes.** If somebody moved the deadline since version 7, a new description made from version 7 is
  saved, and the deadline stays.
- A deletion, a restore, and a command that changes something other than the object's own fields are compared with the whole object:
  any newer change refuses them.
- A version higher than the current one is refused: it is of other data, for example from before a restored backup.
- Earlier steps of the same batch are not in the way of later ones.
- What happened to an object before the server was upgraded to this check is not known by field: a change made from a version older than
  that is refused, whatever field it is.

### Without a version

The change is made as before: **the last write wins**. Clients written earlier keep working, and may lose a text that somebody
saved in between. Send the version whenever a person or a program edited a text it had read before.

Some changes need no version, because they say what to do and not what the result is:

| Instead of | Send |
|---|---|
| `tasks.task.update` with the whole description, to tick an item | `tasks.task.check` with `text`, `line` and `done` |
| `tasks.task.update` with `labelIds` | `addLabelIds`, `removeLabelIds` |
| `tasks.task.update` with `watcherIds` | `tasks.task.follow` |

## For agents (MCP)

`koles_task` and `koles_query` with `op: "get"` show the version. `koles_execute`, `koles_batch`, `koles_delete` and `koles_admin` take
`expectedVersion`. **For a task's description it is required**: an agent can hold a text for minutes before it writes it back.
When it is refused, the answer has the current version, and the current text if it is not long.
