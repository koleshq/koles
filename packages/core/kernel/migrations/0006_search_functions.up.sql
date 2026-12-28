-- 0006_search_functions (hand-written): the non-table part of full-text search (ADR 0016 §2) that drizzle does not
-- model — the extensions and the IMMUTABLE normaliser the generated core.entity.search_vector (0007_search) is built on.
-- pg_trgm is required (typo/prefix fallback on titles). unaccent is optional: when the server does not ship it the
-- normaliser is the identity and search simply stays accent-sensitive.
create extension if not exists pg_trgm with schema public;

do $$
begin
  begin
    create extension if not exists unaccent with schema public;
  exception when others then
    raise notice 'unaccent is not available (%), search stays accent-sensitive', sqlerrm;
  end;
  if exists (select 1 from pg_extension where extname = 'unaccent') then
    -- unaccent(text) is STABLE (it looks the dictionary up by search_path); naming the dictionary makes the result
    -- depend on the argument only, which is what a generated column and its index need.
    create function core.search_norm(text) returns text language sql immutable parallel safe strict
      as $f$ select lower(public.unaccent('public.unaccent'::regdictionary, $1)) $f$;
  else
    create function core.search_norm(text) returns text language sql immutable parallel safe strict
      as $f$ select lower($1) $f$;
  end if;
end $$;

grant execute on function core.search_norm(text) to koles_core;
