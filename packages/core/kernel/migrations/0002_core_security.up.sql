-- 0002_core_security (hand-written): the non-table part of the core schema that drizzle does not model —
-- tenant isolation (RLS) on every tenant-scoped core table and the grants of the core/system roles.
-- Roles themselves are created by the runner (migrate.ts ensureRoles) before any core migration runs.
-- A new tenant-scoped core table needs its RLS + grants in a hand-written migration like this one.
revoke all on schema core from public;

do $$
declare t text;
begin
  foreach t in array array['membership','tenant_module','entity','tenant_sync','sync_log','command_log','audit_log','outbox'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format($p$create policy tenant_isolation on core.%I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

grant usage on schema core to koles_core, koles_system;
grant select, insert, update, delete on all tables in schema core to koles_core;
grant usage on all sequences in schema core to koles_core;
-- Cross-tenant infrastructure (outbox dispatcher) — BYPASSRLS role, narrow grants.
grant select, update on core.outbox to koles_system;
grant select on core.tenant_module to koles_system;
