-- 0034_fields_security down (hand-written): revoke the grants, drop the policies, turn RLS off.
revoke select (tenant_id, changed_at, applied_at) on core.field_class_override from koles_system;
revoke select, insert, update, delete on core.field_class_override from koles_core;
revoke select, insert, update, delete on core.group_member from koles_core;
drop policy tenant_isolation on core.field_class_override;
alter table core.field_class_override no force row level security;
alter table core.field_class_override disable row level security;
drop policy tenant_isolation on core.group_member;
alter table core.group_member no force row level security;
alter table core.group_member disable row level security;
