-- 0019_discussion_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke select (tenant_id, deleted_at, purged_at) on core.message from koles_system;
revoke select, insert, update, delete on core.discussion, core.message, core.message_reaction, core.message_revision from koles_core;
do $$
declare t text;
begin
  foreach t in array array['discussion','message','message_reaction','message_revision'] loop
    execute format('drop policy tenant_isolation on core.%I', t);
    execute format('alter table core.%I no force row level security', t);
    execute format('alter table core.%I disable row level security', t);
  end loop;
end $$;
