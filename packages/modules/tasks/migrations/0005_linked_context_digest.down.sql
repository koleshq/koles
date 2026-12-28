-- 0005_linked_context_digest down (hand-written): back to 0004 — a task no longer keeps the messages linked to it as context,
-- the deadline digest forgets which day it ran (the next tick sends today's again), and a task another module asked for
-- (source `event`) counts as made through the API. The relations `core.related` to the messages stay in the graph; the
-- task snapshots keep `linked` as history until the task is written again.
update mod_tasks.task set source = 'api' where source = 'event';
alter table mod_tasks.task drop constraint task_source_check,
  add constraint task_source_check check (source in ('ui', 'api', 'ai', 'template', 'recurrence', 'import'));
drop table mod_tasks.task_message;
drop table mod_tasks.digest_day;
