# Move from Linear

`kolesctl import linear` brings teams, issues, comments and relations into a space of your own server. **ENG-123 stays ENG-123** when the key is free.

**It has been tested on synthetic data in Linear's format, not on a real workspace.** Start with `--dry-run`, read the report, and make a backup
(`kolesctl backup`) before the import.

## 1. Choose the source

| | API key | CSV |
|---|---|---|
| Issues, states, labels, assignees, priorities, estimates, dates, subtasks | ✓ | ✓ |
| Comments, threads, reactions | ✓ | — |
| Relations | ✓ | — |
| Links and files | ✓ | — |
| Private teams | those the key's owner is in | — (it does not say which are private) |

**Use the key if you can.** Make a personal API key in Linear's settings with the right to read, and delete it after the import. The CSV is made
in the workspace settings → **Import/Export**. Give both and they are joined by the issue's ID.

**A CSV does not say whether a team is private.** From a CSV alone every team becomes a project everyone in the space reads; the import names them before
it starts, in a dry run too. With a key and a CSV together, a team the key does not see is left out, because it may be private: name those that everyone may
read in `--public-teams KEY,KEY`.

## 2. Count, then import

You need a team space with Tasks switched on, and `kolesctl` ([README](../../README.md#kolesctl)).

```sh
read -rs LINEAR_API_KEY && export LINEAR_API_KEY       # paste the key; it is not shown or kept in the history
pnpm kolesctl import linear --token-env LINEAR_API_KEY --dir koles --dry-run
pnpm kolesctl import linear --token-env LINEAR_API_KEY --dir koles
```

or, with the CSV:

```sh
pnpm kolesctl import linear export.csv --dir koles --dry-run
```

`--token-env` takes the **name** of the variable. The key is not printed, logged or written to the report. `--dir` is the folder of your Compose project; a
server without Docker uses `--env-file .env`.

The other flags are those of the [Slack import](slack.md#3-import), and `--workspace <name>`: give each its own name when you import two Linear
workspaces into one space, and the same name each time you repeat it.

**If it stops, run it again**: what is here is skipped. You can start with the CSV and add comments with the key later.

## What is imported

| Linear | Koles |
|---|---|
| Active people | by email. Someone without an account gets one, without a letter |
| Team | a project with the same key. If the key is taken it gets another, and issues are still found by their old ID |
| Private team | a private project with the same people. Whoever runs the import is not added unless they are in the team |
| State | a status of the same name; triage, backlog and unstarted count as to do |
| Issue | a task: title, description, priority, due date, assignee, creator, times |
| Label | a label |
| Linear project | a label |
| Label or project that only a private team has | its name in the description of the task: everyone in the space sees every label |
| Estimate | story points, on the scale 1, 2, 3, 5, 8, 13 |
| Sub-issue | a subtask, up to three levels |
| Comment, thread, reaction | the discussion of the task |
| Blocks, related, duplicate | relations |
| Attachment, link | a list **Links** at the end of the description |
| File uploaded to Linear | downloaded with the key |

Nobody gets a notification about imported tasks.

A task always has a creator. When the one in Linear has no account here, whoever runs the import stands in for them, does not follow the task, and
the description ends with *Created in Linear by* and the name.

## Known losses

Each one is listed in the report with its id and the reason.

- **Cycles and milestones**: the issue comes, which cycle or milestone it was in does not
- Estimates that are not on the scale
- An assignee who is not in the private project; people of a private team beyond the first 200
- Estimates of issues that came after a project was made without estimates
- A parent in another team, or too deep: the task stays, one level up or on its own
- "Similar" relations, and those that would make tasks block each other in a circle
- Accounts of deactivated people and applications; what they wrote stays under their name
- Private teams in which nobody has a full account: there would be nobody to show them to
- Issues in the trash
- Initiatives, documents, the description and dates of a Linear project, and comments on them
- Files when only the CSV is given

**Not read, so not in the report**: the history of issues, project updates, subscribers, views, templates, customer requests, and private teams
the key's owner is not in.

## Running it again

Changes made in Linear after the first import are not carried over to tasks that are here already; new issues and comments are added. What you
deleted in Koles stays deleted.

**Who reads what was private stays the same.** A team that has become private in Linear gets nothing new while its project here is open to everyone: make the
project private and run the import again. A private project gets nothing new while it has people here who are not in the team: take them out first. People who
joined the team since are not added. An issue moved to a private team stays the task it was: while people outside that team read the task, no new comments or
files go to it. The report says each of these. To take an import back, restore the backup.
