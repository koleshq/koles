-- 0004_identity_security (hand-written): isolation and grants for the tables 0003_identity added.
-- Sign-in tables (auth_identity, session, verification) are global like core.account: no tenant_id, reachable
-- only by the core role (Better Auth runs under it). core.invite is tenant-scoped: forced RLS like 0002.
-- The system role (BYPASSRLS) gets the two cross-space reads identity needs and nothing else: an account's own
-- memberships (the space list, "is there a personal space") and pending invites by email or token hash, with
-- the inviter's display name.
grant select, insert, update, delete on core.auth_identity, core.session, core.verification, core.invite to koles_core;

alter table core.invite enable row level security;
alter table core.invite force row level security;
create policy tenant_isolation on core.invite
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select on core.membership, core.tenant, core.invite to koles_system;
grant select (id, name) on core.account to koles_system;
