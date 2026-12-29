# Move from Slack

`kolesctl import slack` brings a Slack export into a space of your own server: people, channels, threads, messages, reactions, mentions and files.

**It has been tested on synthetic exports in Slack's format, not on a large real one.** Start with `--dry-run`, read the report, and make a
backup (`kolesctl backup`) before the import.

## 1. Export

In Slack: workspace settings → **Import/Export Data** → **Export**. The owner or an admin gets a `.zip`. What is in it depends on Slack: the standard export has
public channels only. Private channels and direct messages need an export of all conversations, which Slack gives on some plans and on request. The import
takes whichever of them the file holds. Do not unpack it.

The files themselves are not in the zip, only links to them, and those links stop working after a while: import soon after the export. A zip with
the files inside, in `__uploads/<file id>/`, works too.

## 2. Count

You need a team space with Messages switched on, and `kolesctl` ([README](../../README.md#kolesctl)).

```sh
pnpm kolesctl import slack export.zip --dir koles --dry-run
```

`--dir` is the folder of your Compose project. For a server without Docker use `--env-file .env`, or set `DATABASE_URL` and the storage settings the
server has. Nothing is written. The report counts everything as *found = to import + already + lost*.

## 3. Import

```sh
pnpm kolesctl import slack export.zip --dir koles
```

| Flag | |
|---|---|
| `--space <address>` | which team space, when there are several |
| `--as <email>` | the owner or admin it runs as; an owner by default |
| `--people match` | make no accounts: only those already in the space are matched |
| `--no-files` | leave the files out |
| `--report <file>` | where the full report goes |

**If it stops, run it again.** What is here is recognised and skipped, the rest is added. A later, longer export of the same workspace adds what is new.

On a developer's machine 8000 messages without files took about 20 seconds. Files take as long as their download.

## What is imported

| Slack | Koles |
|---|---|
| Active people | by email. Someone without an account gets one and becomes a member of the space; **no letter is sent**. They sign in with a code to that address. Guests become guests |
| Public channel | a channel; one with the same name is joined |
| Private channel (from any file of the export, by its own mark too) | a private channel with the same people. Whoever runs the import is not added unless they were in it. If the name is taken, `-slack` is added |
| Direct and group messages | the same, when everyone in them has an account (9 people at most) |
| Archived channel | an archived one. If a channel here has its name, `-archived` is added: the one here is neither joined nor archived. The report lists it |
| Threads, message times, edited marks | kept |
| Text, blocks, attachments | the markup of Koles |
| Messages of applications and of people without an account | kept, under their name |
| Reactions, mentions, links | kept |
| Files stored in Slack | downloaded; larger than `KOLES_FILE_MAX_BYTES` are lost |

Nobody gets a notification about imported messages.

## Known losses

Each one is listed in the report with its id and the reason, never with the text.

- **Accounts** of deactivated people, bots, people of other companies (Slack Connect) and people without an email. Their messages stay under their name.
- **Direct messages** in which somebody has no account.
- **Private channels** in which nobody has a full account (only guests, or people without one): there would be nobody to show them to.
- Reactions of people without an account, and mentions of people who have none or are not in the conversation (the name stays in the text)
- Slack's own lines ("joined the channel"), and empty messages
- Pins, canvases, lists, cards of link previews
- Files deleted in Slack or hidden by the limit of its free plan
- The log of applications

**Changed, not lost:** a reply also sent to the channel is only in its thread; a reply whose first message is missing stands on its own; a
message over 10 000 characters is split.

**Not in an export at all**: read marks, saved items, reminders, workflows, custom emoji pictures, user groups' settings.

## Running it again

An edit made in Slack after the first import is not carried over. What you deleted in Koles stays deleted, and people you removed are not
brought back. A channel that was joined with one of yours and has been archived in Slack since stays open here. 

**A mention of a private channel** anywhere but in that channel becomes `#private-channel`: its name is not told to people who may not know it.

**Who reads what was private stays the same.** A channel that has become private in Slack gets nothing new while the one here is public: a channel here cannot
be made private, so go on in a new one. A private channel gets nothing new while people here read it who are not in it in Slack: take them out of it here and run
the import again. People who joined it since are not added. The report says each of these.

To take an import back, restore the backup.
