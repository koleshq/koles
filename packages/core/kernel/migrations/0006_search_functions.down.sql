-- 0006_search_functions down (hand-written): the normaliser and the search extensions go (0007_search, which uses
-- them, is reversed first).
drop function if exists core.search_norm(text);
drop extension if exists unaccent;
drop extension if exists pg_trgm;
