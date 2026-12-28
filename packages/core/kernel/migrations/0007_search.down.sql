-- 0007_search down (hand-written): the search indexes and columns of core.entity go.
DROP INDEX "core"."entity_title_trgm";
DROP INDEX "core"."entity_search";
ALTER TABLE "core"."entity" DROP COLUMN "search_vector";
ALTER TABLE "core"."entity" DROP COLUMN "search_text";
