-- 0037_api_token_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke delete on core.api_call from koles_system;
revoke select (id, at) on core.api_call from koles_system;
revoke select (id, tenant_id, account_id, token_hash, expires_at, revoked_at) on core.api_token from koles_system;
revoke usage on sequence core.api_call_id_seq from koles_core;
revoke select, insert on core.api_call from koles_core;
revoke select, insert, update, delete on core.api_policy from koles_core;
revoke select, insert, update, delete on core.api_token from koles_core;
do $$
declare t text;
begin
  foreach t in array array['api_token', 'api_policy', 'api_call'] loop
    execute format('drop policy tenant_isolation on core.%I', t);
    execute format('alter table core.%I no force row level security', t);
    execute format('alter table core.%I disable row level security', t);
  end loop;
end $$;
