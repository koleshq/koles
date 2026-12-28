-- 0020_search_candidates (hand-written): the search's index lookups, done where RLS does not hide the indexes.
-- core.entity has FORCE ROW LEVEL SECURITY; its policy is a security barrier, and a user condition whose operator is not
-- LEAKPROOF may not run before it — `@@` (ts_match_vq) and pg_trgm's `<%` are not, so under the core role the planner
-- could never use the GIN indexes entity_search / entity_title_trgm: every search read the whole space (measured in
-- on 50 000 messages: 22–35 ms to find 333 hits, 270–740 ms for a typo; through the index 1.7 ms).
-- These two functions find the candidate ids with the index, in the CURRENT space only (the same tenant setting the
-- policy reads; unset → nothing), best first, at most `cap` of them (null = all), and return ids — no text. Every read
-- rule (policy, audience, root of visibility, modules, deletion) is applied by the caller's query to the rows it then
-- reads (search.ts), exactly as before. Owned by koles_system (BYPASSRLS), granted only the columns this needs.
grant select (id, tenant_id, deleted_at, updated_at, title, search_vector) on core.entity to koles_system;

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
