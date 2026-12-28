-- 0009_files_security (hand-written): isolation and grants for core.file (0008_files), like 0002 for the other
-- tenant-scoped core tables — forced RLS on tenant_id, the core role reads and writes it. The system role (BYPASSRLS)
-- may read only a file's tenant: a download link carries just the file id, and the space it belongs to is looked up
-- before the caller's membership and read rights are checked in that space (ADR 0016 §1).
alter table core.file enable row level security;
alter table core.file force row level security;
create policy tenant_isolation on core.file
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update, delete on core.file to koles_core;
grant select (id, tenant_id) on core.file to koles_system;
