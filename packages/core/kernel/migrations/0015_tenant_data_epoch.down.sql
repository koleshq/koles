-- 0015_tenant_data_epoch down (hand-written): drop the space's data epoch (client cache reset on a new epoch).
alter table core.tenant drop column data_epoch;
