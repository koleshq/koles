-- 0004_message_source down (hand-written): back to 0003 — a task no longer remembers the message it came from. The relation
-- `core.related` from that message (the card under it) stays in the graph; the task snapshots keep the field as history.
alter table mod_tasks.task drop column source_message_id;
