-- 0039_oauth_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke delete on core.oauth_client, core.oauth_grant, core.oauth_token from koles_system;
revoke select (id, kind, created_at, stale_at) on core.oauth_client from koles_system;
revoke select (hash, tenant_id, grant_id, kind, expires_at) on core.oauth_token from koles_system;
revoke select (id, tenant_id, account_id, client_id, created_at, expires_at, activated_at, revoked_at) on core.oauth_grant from koles_system;
revoke select, insert, update, delete on core.oauth_token from koles_core;
revoke select, insert, update, delete on core.oauth_grant from koles_core;
revoke select, insert, update, delete on core.oauth_client from koles_core;
do $$
declare t text;
begin
  foreach t in array array['oauth_grant', 'oauth_token'] loop
    execute format('drop policy tenant_isolation on core.%I', t);
    execute format('alter table core.%I no force row level security', t);
    execute format('alter table core.%I disable row level security', t);
  end loop;
end $$;
