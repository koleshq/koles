-- 0039_oauth_security (hand-written): isolation and grants for the tables of 0038_oauth (ADR 0024) — forced RLS on tenant_id
-- for grants and their tokens, read and written by the core role only. The applications belong to the installation: no
-- tenant_id, no RLS, nothing secret in them. The system role finds a token's space by its hash and erases what is over.
do $$
declare t text;
begin
  foreach t in array array['oauth_grant', 'oauth_token'] loop
    execute format('alter table core.%I enable row level security', t);
    execute format('alter table core.%I force row level security', t);
    execute format($p$create policy tenant_isolation on core.%I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

grant select, insert, update, delete on core.oauth_client to koles_core;
grant select, insert, update, delete on core.oauth_grant to koles_core;
grant select, insert, update, delete on core.oauth_token to koles_core;
grant select (id, tenant_id, account_id, client_id, created_at, expires_at, activated_at, revoked_at) on core.oauth_grant to koles_system;
grant select (hash, tenant_id, grant_id, kind, expires_at) on core.oauth_token to koles_system;
grant select (id, kind, created_at, stale_at) on core.oauth_client to koles_system;
grant delete on core.oauth_client, core.oauth_grant, core.oauth_token to koles_system;
