-- 0014_search_key_separators (hand-written): the search normaliser (0006) also turns the separators of object keys
-- (`GEN-5`, `web_2`, `a/b`) into spaces, so the index holds `gen` + `5` — exactly what the query side (search.ts
-- toTsQuery, which splits on every non-letter/digit) looks for. Before, the `simple` parser read `GEN-5` as `gen` and
-- the signed number `-5`, and a query for GEN-5 never met it. Every stored search_vector is recomputed (the column
-- is generated from core.search_norm, so rewriting the rows is what rebuilds it and the GIN index).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'unaccent') then
    create or replace function core.search_norm(text) returns text language sql immutable parallel safe strict
      as $f$ select regexp_replace(lower(public.unaccent('public.unaccent'::regdictionary, $1)), '[-_/‐‑‒–—]+', ' ', 'g') $f$;
  else
    create or replace function core.search_norm(text) returns text language sql immutable parallel safe strict
      as $f$ select regexp_replace(lower($1), '[-_/‐‑‒–—]+', ' ', 'g') $f$;
  end if;
end $$;

update core.entity set search_text = search_text;
