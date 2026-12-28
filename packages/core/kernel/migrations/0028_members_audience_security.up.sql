-- 0028_members_audience_security (hand-written): the members marker of an audience (ADR 0019 §1) is read against the
-- reader's role NOW — on every path of the read rule (`visibleSql`, `viewersSql`), some of which run under a module's role
-- (`ctx.getEntity`, a command's object check), and a module never reads core.membership (ADR 0008). This function answers
-- exactly one question for the CURRENT space (the tenant setting the policies read; unset → false): is this account a
-- member whose role is not `guest`. Owned by koles_system (BYPASSRLS, which 0004_identity_security grants the select on
-- core.membership), executable by the core role and by every module role (migrate.ts `enforceModuleContract`).
create function core.member_not_guest(account uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog
  as $f$ select exists (select 1 from core.membership m
         where m.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and m.account_id = account and m.role <> 'guest') $f$;
alter function core.member_not_guest(uuid) owner to koles_system;
revoke all on function core.member_not_guest(uuid) from public;
grant execute on function core.member_not_guest(uuid) to koles_core;
do $$
declare r text;
begin
  for r in select rolname from pg_roles where rolname like 'mod\_%' loop
    execute format('grant execute on function core.member_not_guest(uuid) to %I', r);
  end loop;
end $$;
