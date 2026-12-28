-- 0019_discussion_security (hand-written): isolation and grants for the discussion tables (0018_discussion), like 0002
-- for the other tenant-scoped core tables — forced RLS on tenant_id; only the core role reads and writes them (ADR 0018
-- §2: a module never writes them — `ctx.discussion` and the core commands do). The system role reads which spaces have
-- deleted messages waiting for the purge job (cross-tenant, like the outbox dispatcher) — the columns it needs, no text.
do $$
declare t text;
begin
  foreach t in array array['discussion','message','message_reaction','message_revision'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format($p$create policy tenant_isolation on core.%I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

-- delete: reactions are removed by unreact; revisions and every table by the dev reset of a space.
grant select, insert, update, delete on core.discussion, core.message, core.message_reaction, core.message_revision to koles_core;
grant select (tenant_id, deleted_at, purged_at) on core.message to koles_system;
