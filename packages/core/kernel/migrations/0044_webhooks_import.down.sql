-- 0044_webhooks_import down (hand-written). A source of ours the earlier code does not know becomes `system`; the names of
-- authors without an account go with their column.
update core.message set source = 'system' where source in ('webhook', 'import');
alter table core.message drop constraint message_source_check,
  add constraint message_source_check check (source in ('ui', 'api', 'ai', 'event', 'system', 'undo'));
alter table core.message drop constraint message_author_name_check;
alter table core.message drop column author_name;
drop table core.webhook_delivery;
drop table core.webhook;
drop table core.incoming_hook;
drop table core.import_map;
