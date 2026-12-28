-- 0043_bootstrap_push_security (hand-written): the tables of 0042_bootstrap_push (ADR 0026) belong to the installation or to
-- an account, not to a space, so there is no tenant to isolate by. The core role alone reads and writes them: no module, and
-- not the system role.
grant select, insert, update, delete on core.bootstrap_token, core.push_vapid, core.push_subscriptions to koles_core;
