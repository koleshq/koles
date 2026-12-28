-- 0043_bootstrap_push_security down (hand-written): take the grants back.
revoke select, insert, update, delete on core.bootstrap_token, core.push_vapid, core.push_subscriptions from koles_core;
