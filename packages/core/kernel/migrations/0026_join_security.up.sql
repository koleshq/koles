-- 0026_join_security (hand-written): isolation and grants for the tables 0025_join added, like 0004 for invites —
-- forced RLS on tenant_id; only the core role reads and writes them (the core.domain.* / core.join.* commands).
-- The system role (BYPASSRLS) gets the two cross-space reads "where you land" needs (ADR 0012 §4, grill S8) and nothing
-- more: which spaces bind a domain and with what policy, and the state of an account's own requests.
alter table core.tenant_domain enable row level security;
alter table core.tenant_domain force row level security;
create policy tenant_isolation on core.tenant_domain
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table core.join_request enable row level security;
alter table core.join_request force row level security;
create policy tenant_isolation on core.join_request
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- delete: only the dev reset of a space (requests) and unbinding a domain.
grant select, insert, update, delete on core.tenant_domain, core.join_request to koles_core;
grant select (tenant_id, domain, policy) on core.tenant_domain to koles_system;
grant select (tenant_id, account_id, status) on core.join_request to koles_system;
