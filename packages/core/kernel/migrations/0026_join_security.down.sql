-- 0026_join_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke select (tenant_id, account_id, status) on core.join_request from koles_system;
revoke select (tenant_id, domain, policy) on core.tenant_domain from koles_system;
revoke select, insert, update, delete on core.tenant_domain, core.join_request from koles_core;
drop policy tenant_isolation on core.join_request;
alter table core.join_request no force row level security;
alter table core.join_request disable row level security;
drop policy tenant_isolation on core.tenant_domain;
alter table core.tenant_domain no force row level security;
alter table core.tenant_domain disable row level security;
