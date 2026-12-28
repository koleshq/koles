-- 0004_identity_security down (hand-written): revoke the grants, drop the invite policy, turn its RLS off.
revoke select (id, name) on core.account from koles_system;
revoke select on core.membership, core.tenant, core.invite from koles_system;
drop policy tenant_isolation on core.invite;
alter table core.invite no force row level security;
alter table core.invite disable row level security;
revoke select, insert, update, delete on core.auth_identity, core.session, core.verification, core.invite from koles_core;
