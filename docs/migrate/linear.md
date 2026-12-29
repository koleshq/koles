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
it starts, in a dry run too. **If you started with a CSV and a team is private,** import again with the key and
`--private-teams KEY,KEY`: see [below](#running-it-again). With a key and a CSV together, a team the key does not see is left out, because it may be private: name those that everyone may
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
| Team | a project with the same key. If the key is taken it gets another, and an issue is still found by its old ID, unless another task here has that ID: the report names those |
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
- An assignee who is not in the private project; people of a private team beyond the first 1000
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

Changes made in Linear after the first import are not carried over to tasks that are here already; new issues, comments, relations, links and files are
added, also to tasks that came from a CSV. What you deleted in Koles stays deleted. An issue whose number was taken here by a task made since gets a new number,
and the old one finds that other task; the report names it.

**Who reads what was private stays the same.** A private team gets nothing new while people who are not in it read its project here: the project is open to
everyone, because it came from a CSV or the team has become private since, or somebody in it has left the team. The report names each. To go on, name the team:

```sh
pnpm kolesctl import linear --token-env LINEAR_API_KEY --private-teams ENG,SEC --dir koles --dry-run
```

`--private-teams` makes the project private and leaves in it the people of the team who have an account here, and nobody else: those who joined the team are
added, everyone else is taken out, whoever ran the import and the project's creator too. Then the import goes on. It needs the key, because a CSV does not say
who is in a team, and somebody in the team with a full account. Labels that came with the first import stay visible to the whole space.

**Making the project private by hand, in its settings, is not always enough.** Koles keeps in it the project's creator (of a project that was open to everyone, whoever
ran the import), the person who makes it private, and the owners of the space when that person is not an owner; admins too when they are a member. If one of these is
not in the team, the next import still adds nothing. The flag has no such exception.

Without `--private-teams`, people who joined the team since are not added. An issue moved to a private team stays the task it was: while people outside that team
read the task, no new comments, links or files go to it. Somebody in the team can move the task to the team's project; the next import then goes on.

The report says each of these. To take an import back, restore the backup.
