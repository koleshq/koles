-- 0034_fields_security (hand-written): isolation and grants for the tables of 0033_fields (ADR 0018 §5–6) — forced RLS on
-- tenant_id; only the core role reads and writes them: a module learns its groups through `ctx.can` and never reads who is
-- in them, the field classes are applied by the core's one point of cutting. The system role finds the spaces where the
-- job `core.field.reclass` has work (cross-tenant, like the inbox wake) — the columns it needs, no field names.
alter table core.group_member enable row level security;
alter table core.group_member force row level security;
create policy tenant_isolation on core.group_member
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table core.field_class_override enable row level security;
alter table core.field_class_override force row level security;
create policy tenant_isolation on core.field_class_override
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update, delete on core.group_member to koles_core;
grant select, insert, update, delete on core.field_class_override to koles_core;
grant select (tenant_id, changed_at, applied_at) on core.field_class_override to koles_system;
