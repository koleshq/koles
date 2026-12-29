-- 0045_webhooks_import_security (hand-written): isolation and grants for the tables of 0044_webhooks_import (ADR 0027) —
-- forced RLS on tenant_id, read and written by the core role only. The system role finds which space an incoming address
-- belongs to by its hash, which spaces want an event, what waits to be sent and what is old; never an address or a secret.
do $$
declare t text;
begin
  foreach t in array array['webhook', 'webhook_delivery', 'incoming_hook', 'import_map'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format($p$create policy tenant_isolation on core.%I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

grant select, insert, update, delete on core.webhook, core.webhook_delivery, core.incoming_hook, core.import_map to koles_core;
grant select (tenant_id, events, enabled) on core.webhook to koles_system;
grant select (id, tenant_id, state, next_attempt_at, created_at) on core.webhook_delivery to koles_system;
grant delete on core.webhook_delivery to koles_system;
grant select (id, tenant_id, token_hash, revoked_at) on core.incoming_hook to koles_system;
