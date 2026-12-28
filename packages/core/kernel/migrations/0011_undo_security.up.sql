-- 0011_undo_security (hand-written): isolation and grants for core.command_tx (0010_undo), like 0002 for the other
-- tenant-scoped core tables — forced RLS on tenant_id; only the core role reads and writes it (ADR 0016 §4).
alter table core.command_tx enable row level security;
alter table core.command_tx force row level security;
create policy tenant_isolation on core.command_tx
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update on core.command_tx to koles_core;
