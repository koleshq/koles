-- 0010_undo down (hand-written): drop the command transaction journal and the audit attribution columns.
drop table core.command_tx;
alter table core.audit_log drop column meta;
alter table core.audit_log drop column tx_id;
