-- 0025_join down (hand-written): drop the domain and join-request tables (ADR 0012 §4). The graph entities of the
-- requests (core.join_request rows of core.entity) are data of core.entity, which older migrations own.
drop table core.join_request;
drop table core.tenant_domain;
