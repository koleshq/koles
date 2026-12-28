-- 0002_series_reminders down (hand-written): back to 0001 — the Trash index goes, repeat_of is a plain index again,
-- the reminder index without the deleted filter, and the column dropped (deleted reminders are dropped with it first,
-- so none of them comes back as live).
drop index mod_tasks.task_deleted;
drop index mod_tasks.task_repeat_of;
create index "task_repeat_of" on "mod_tasks"."task" ("repeat_of");
drop index mod_tasks.reminder_due;
delete from mod_tasks.reminder where deleted_at is not null;
alter table mod_tasks.reminder drop column deleted_at;
create index "reminder_due" on "mod_tasks"."reminder" ("remind_at") where fired_at is null;
