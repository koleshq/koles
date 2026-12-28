-- 0001_core down (hand-written): drop every core table, then the schema. Run after 0002_core_security down.
drop table core.outbox, core.audit_log, core.command_log, core.sync_log, core.tenant_sync, core.entity,
  core.tenant_module, core.module_migration, core.module_install, core.membership, core.tenant, core.account;
drop schema core;
