-- 0045_webhooks_import_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke select (id, tenant_id, token_hash, revoked_at) on core.incoming_hook from koles_system;
revoke delete on core.webhook_delivery from koles_system;
revoke select (id, tenant_id, state, next_attempt_at, created_at) on core.webhook_delivery from koles_system;
revoke select (tenant_id, events, enabled) on core.webhook from koles_system;
revoke select, insert, update, delete on core.webhook, core.webhook_delivery, core.incoming_hook, core.import_map from koles_core;
do $$
declare t text;
begin
  foreach t in array array['webhook', 'webhook_delivery', 'incoming_hook', 'import_map'] loop
    execute format('drop policy tenant_isolation on core.%I', t);
    execute format('alter table core.%I no force row level security', t);
    execute format('alter table core.%I disable row level security', t);
  end loop;
end $$;
