-- 0042_bootstrap_push down (hand-written): the setup link, the server's push keys and every push subscription go.
DROP TABLE IF EXISTS "core"."push_subscriptions";
DROP TABLE IF EXISTS "core"."push_vapid";
DROP TABLE IF EXISTS "core"."bootstrap_token";
