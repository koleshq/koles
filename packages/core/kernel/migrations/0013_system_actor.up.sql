-- 0013_system_actor (hand-written, ADR 0017 §1–2): data and functions drizzle does not model.
--   1. The system actor — the one core.account row with kind = 'system' (fixed id = SYSTEM_ACTOR_ID in src/system.ts).
--      `.invalid` is a reserved domain: no letter can reach it; sign-in refuses it before any code is sent (auth.ts).
--   2. core.time_zone_of(account): the time zone of a member of the CURRENT space (RLS on core.membership), 'UTC' when
--      unset or not a member. SECURITY DEFINER owned by the core role, so a module role (usage on core, CommandContext /
--      QueryContext.timeZoneOf) reads exactly this one field and nothing else of core.account.
--   3. The job worker lists the spaces of a module under the system role; it also needs to know the installed modules
--      to drop the schedules of jobs no module declares any more.
insert into core.account (id, email, name, email_verified, kind)
values ('00000000-0000-4000-8000-000000000001', 'system@koles.invalid', 'Система', false, 'system');

create function core.time_zone_of(account uuid) returns text language sql stable security definer
  set search_path = pg_catalog
  as $f$ select coalesce((select a.time_zone from core.account a join core.membership m on m.account_id = a.id where a.id = account), 'UTC') $f$;
alter function core.time_zone_of(uuid) owner to koles_core;

grant select on core.module_install to koles_system;
