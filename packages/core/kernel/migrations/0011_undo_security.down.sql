-- 0011_undo_security down (hand-written): revoke the grants, drop the policy, turn RLS off.
revoke select, insert, update on core.command_tx from koles_core;
drop policy tenant_isolation on core.command_tx;
alter table core.command_tx no force row level security;
alter table core.command_tx disable row level security;
