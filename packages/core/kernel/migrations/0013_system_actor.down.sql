-- 0013_system_actor down (hand-written): the grant, the function and the system actor go. The audit keeps its
-- actor ids (no foreign key), so rows written by jobs stay readable as history.
revoke select on core.module_install from koles_system;
drop function core.time_zone_of(uuid);
delete from core.account where id = '00000000-0000-4000-8000-000000000001';
