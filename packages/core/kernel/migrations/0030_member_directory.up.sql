-- 0030_member_directory (hand-written): the directory of the space's members for modules (ADR 0020 §2). A module never
-- reads core.account or core.membership (ADR 0008); `ctx.members()` / `ctx.member(id)` read this function instead. It
-- answers for the CURRENT space only (the tenant setting the policies read; unset → nothing) and gives exactly what a
-- module needs to address people: id, name, role, time zone — never the email (ADR 0020 §2: a module that needs to write
-- to someone asks the core, which sends the letter). The system account is never a member. Owned by the core role (like
-- core.time_zone_of, 0013): core.membership's RLS and the explicit tenant filter both keep it inside the space.
-- Executable by the core role and by every module role (migrate.ts `enforceModuleContract` grants new modules).
create function core.member_directory() returns table (id uuid, name text, role text, time_zone text) language sql stable security definer
  set search_path = pg_catalog
  as $f$ select a.id, a.name, m.role, coalesce(a.time_zone, 'UTC') from core.membership m join core.account a on a.id = m.account_id
         where m.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid order by a.name, a.id $f$;
alter function core.member_directory() owner to koles_core;
revoke all on function core.member_directory() from public;
grant execute on function core.member_directory() to koles_core;
do $$
declare r text;
begin
  for r in select rolname from pg_roles where rolname like 'mod\_%' loop
    execute format('grant execute on function core.member_directory() to %I', r);
  end loop;
end $$;
