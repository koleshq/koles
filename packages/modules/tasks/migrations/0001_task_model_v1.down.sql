-- 0001_task_model_v1 down (hand-written). The schema mod_tasks, its RLS policies and grants belong to the runner.
-- Dependents first: every table referencing another is dropped before it.
drop table mod_tasks.activity;
drop table mod_tasks.reminder;
drop table mod_tasks.dependency;
drop table mod_tasks.task_watcher;
drop table mod_tasks.task_label;
drop table mod_tasks.task_key_alias;
drop table mod_tasks.task;
drop table mod_tasks.task_view;
drop table mod_tasks.template;
drop table mod_tasks.label;
drop table mod_tasks.tenant_counter;
drop table mod_tasks.status;
drop table mod_tasks.project_member;
drop table mod_tasks.project;
drop table mod_tasks.cycle;
drop table mod_tasks.cadence;
