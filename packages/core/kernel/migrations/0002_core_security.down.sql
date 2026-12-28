-- 0002_core_security down (hand-written): revoke the role grants, drop the tenant policies, turn RLS off.
-- `revoke all on schema core from public` has nothing to undo: a new schema grants public nothing.
revoke select on core.tenant_module from koles_system;
revoke select, update on core.outbox from koles_system;
revoke usage on all sequences in schema core from koles_core;
revoke select, insert, update, delete on all tables in schema core from koles_core;
revoke usage on schema core from koles_core, koles_system;

do $$
declare t text;
begin
  foreach t in array array['membership','tenant_module','entity','tenant_sync','sync_log','command_log','audit_log','outbox'] loop
    execute format('drop policy tenant_isolation on core.%I', t);
    execute format('alter table core.%I no force row level security', t);
    execute format('alter table core.%I disable row level security', t);
  end loop;
end $$;
