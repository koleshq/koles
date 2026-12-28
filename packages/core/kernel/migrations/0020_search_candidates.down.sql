-- 0020_search_candidates down (hand-written): drop the candidate functions and the system role's column grant.
drop function core.title_matches(text, integer);
drop function core.search_matches(tsquery, integer);
revoke select (id, tenant_id, deleted_at, updated_at, title, search_vector) on core.entity from koles_system;
