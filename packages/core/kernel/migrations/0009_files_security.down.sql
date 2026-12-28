-- 0009_files_security down (hand-written): revoke the grants, drop the policy, turn RLS off.
revoke select (id, tenant_id) on core.file from koles_system;
revoke select, insert, update, delete on core.file from koles_core;
drop policy tenant_isolation on core.file;
alter table core.file no force row level security;
alter table core.file disable row level security;
