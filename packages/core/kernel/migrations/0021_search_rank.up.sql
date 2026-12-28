-- 0021_search_rank (hand-written): the candidate functions of 0020 return the score they ordered by, once.
-- Measured on 50 000 messages (discussion.test.ts, perf): a word in every message made core.search_matches rank all
-- 50 000 rows and the caller's query rank its 1 000 candidates again; a typo made core.title_matches compute
-- word_similarity per candidate and the caller once more. Now each function returns (id, score) and the caller orders by
-- that score; the space is read once per call (the tenant setting is an init plan, not a per-row call). The contract is
-- unchanged: ids of the current space only (unset → nothing), best first, at most `cap` (null = all), no text; every read
-- rule is applied by the caller's query to the rows it then reads (search.ts). Owned by koles_system, as in 0020.
drop function core.search_matches(tsquery, integer);
drop function core.title_matches(text, integer);

create function core.search_matches(q tsquery, cap integer) returns table (id uuid, rank real) language sql stable security definer rows 200
  set search_path = pg_catalog
  as $f$ select e.id, ts_rank(e.search_vector, q) from core.entity e
         where e.tenant_id = (select nullif(current_setting('app.tenant_id', true), '')::uuid) and e.search_vector @@ q and e.deleted_at is null
         order by 2 desc, e.updated_at desc, e.id
         limit cap $f$;
alter function core.search_matches(tsquery, integer) owner to koles_system;
revoke all on function core.search_matches(tsquery, integer) from public;
grant execute on function core.search_matches(tsquery, integer) to koles_core;

-- `<%` reads pg_trgm.word_similarity_threshold of the caller's transaction (search.ts sets it).
create function core.title_matches(q text, cap integer) returns table (id uuid, similarity real) language sql stable security definer rows 200
  set search_path = pg_catalog
  as $f$ select e.id, public.word_similarity(q, e.title) from core.entity e
         where e.tenant_id = (select nullif(current_setting('app.tenant_id', true), '')::uuid) and q operator(public.<%) e.title and e.deleted_at is null
         order by 2 desc, e.updated_at desc, e.id
         limit cap $f$;
alter function core.title_matches(text, integer) owner to koles_system;
revoke all on function core.title_matches(text, integer) from public;
grant execute on function core.title_matches(text, integer) to koles_core;
