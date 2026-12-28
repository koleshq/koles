-- 0022_inbox down (hand-written): drop the inbox table (ADR 0018 §3). Its graph entities (core.inbox_item rows of
-- core.entity) are not dropped here: they are data of core.entity, which older migrations own.
drop table core.inbox_item;
