-- 0038_oauth down (hand-written): the applications, what they were allowed and their tokens go; every connection stops working.
DROP TABLE IF EXISTS "core"."oauth_token";
DROP TABLE IF EXISTS "core"."oauth_grant";
DROP TABLE IF EXISTS "core"."oauth_client";
