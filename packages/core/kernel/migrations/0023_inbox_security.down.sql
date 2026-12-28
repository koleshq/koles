-- 0023_inbox_security down (hand-written): revoke the grants, drop the policy, turn RLS off.
revoke select (tenant_id, state, later_until, state_at, archived_at) on core.inbox_item from koles_system;
revoke select, insert, update, delete on core.inbox_item from koles_core;
drop policy tenant_isolation on core.inbox_item;
alter table core.inbox_item no force row level security;
alter table core.inbox_item disable row level security;
