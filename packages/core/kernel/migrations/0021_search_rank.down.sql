-- 0021_search_rank down (hand-written): back to the 0020 candidate functions, which return ids only.
drop function core.search_matches(tsquery, integer);
drop function core.title_matches(text, integer);

create function core.search_matches(q tsquery, cap integer) returns setof uuid language sql stable security definer rows 200
  set search_path = pg_catalog
  as $f$ select e.id from core.entity e
         where e.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and e.search_vector @@ q and e.deleted_at is null
         order by ts_rank(e.search_vector, q) desc, e.updated_at desc, e.id
         limit cap $f$;
alter function core.search_matches(tsquery, integer) owner to koles_system;
revoke all on function core.search_matches(tsquery, integer) from public;
grant execute on function core.search_matches(tsquery, integer) to koles_core;

-- `<%` reads pg_trgm.word_similarity_threshold of the caller's transaction (search.ts sets it).
create function core.title_matches(q text, cap integer) returns setof uuid language sql stable security definer rows 200
  set search_path = pg_catalog
  as $f$ select e.id from core.entity e
         where e.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and q operator(public.<%) e.title and e.deleted_at is null
         order by public.word_similarity(q, e.title) desc, e.updated_at desc, e.id
         limit cap $f$;
alter function core.title_matches(text, integer) owner to koles_system;
revoke all on function core.title_matches(text, integer) from public;
grant execute on function core.title_matches(text, integer) to koles_core;
