-- 0017_graph_security (hand-written): isolation and grants for core.relation (0016_graph), like 0002 for the other
-- tenant-scoped core tables — forced RLS on tenant_id; only the core role reads and writes it (ADR 0018 §1: relations
-- are written by core commands only and reach modules and clients through the kernel's visibility filter).
alter table core.relation enable row level security;
alter table core.relation force row level security;
create policy tenant_isolation on core.relation
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update, delete on core.relation to koles_core; -- delete: the dev reset of a space only
