-- 0036_api_token down (hand-written): the tokens, the policy and the journal of calls go; every token stops working.
DROP TABLE IF EXISTS "core"."api_call";
DROP TABLE IF EXISTS "core"."api_policy";
DROP TABLE IF EXISTS "core"."api_token";
