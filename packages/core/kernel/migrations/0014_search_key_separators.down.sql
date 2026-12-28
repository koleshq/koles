-- 0014_search_key_separators down (hand-written): the normaliser of 0006 comes back and the vectors are recomputed.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'unaccent') then
    create or replace function core.search_norm(text) returns text language sql immutable parallel safe strict
      as $f$ select lower(public.unaccent('public.unaccent'::regdictionary, $1)) $f$;
  else
    create or replace function core.search_norm(text) returns text language sql immutable parallel safe strict
      as $f$ select lower($1) $f$;
  end if;
end $$;

update core.entity set search_text = search_text;
