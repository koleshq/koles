-- 0037_api_token_security (hand-written): isolation and grants for the tables of 0036_api_token (ADR 0023) — forced RLS on
-- tenant_id, read and written by the core role only. Which space a token belongs to is unknown until it is found, so the
-- system role looks it up by its hash, and only in the columns that takes; it also erases old rows of the journal of calls.
do $$
declare t text;
begin
  foreach t in array array['api_token', 'api_policy', 'api_call'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format($p$create policy tenant_isolation on core.%I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

grant select, insert, update, delete on core.api_token to koles_core;
grant select, insert, update, delete on core.api_policy to koles_core;
grant select, insert on core.api_call to koles_core;
grant usage on sequence core.api_call_id_seq to koles_core;
grant select (id, tenant_id, account_id, token_hash, expires_at, revoked_at) on core.api_token to koles_system;
grant select (id, at) on core.api_call to koles_system;
grant delete on core.api_call to koles_system;
