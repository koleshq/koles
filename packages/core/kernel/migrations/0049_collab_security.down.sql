-- 0049_collab_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke select (entity_id, tenant_id, seq, settled_seq, edited_at) on core.collab_doc from koles_system;
revoke select, insert, update, delete on core.collab_doc, core.collab_update from koles_core;
do $$
declare t text;
begin
  foreach t in array array['collab_doc', 'collab_update'] loop
    execute format('drop policy tenant_isolation on core.%I', t);
    execute format('alter table core.%I no force row level security', t);
    execute format('alter table core.%I disable row level security', t);
  end loop;
end $$;
