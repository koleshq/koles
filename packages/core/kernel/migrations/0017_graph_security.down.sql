-- 0017_graph_security down (hand-written): revoke the grants, drop the policy, turn RLS off.
revoke select, insert, update, delete on core.relation from koles_core;
drop policy tenant_isolation on core.relation;
alter table core.relation no force row level security;
alter table core.relation disable row level security;
