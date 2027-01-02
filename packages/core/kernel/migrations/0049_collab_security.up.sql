-- 0049_collab_security (hand-written): isolation and grants for the tables of 0048_collab (ADR 0030) — forced RLS on
-- tenant_id, read and written by the core role only. The system role finds which texts wait to be settled; never a text.
do $$
declare t text;
begin
  foreach t in array array['collab_doc', 'collab_update'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format($p$create policy tenant_isolation on core.%I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

grant select, insert, update, delete on core.collab_doc, core.collab_update to koles_core;
grant select (entity_id, tenant_id, seq, settled_seq, edited_at) on core.collab_doc to koles_system;
