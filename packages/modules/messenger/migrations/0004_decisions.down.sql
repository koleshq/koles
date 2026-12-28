-- 0004_decisions down (hand-written): back to 0003 — the decisions go with their table, a topic's AI mark with its column.
-- Their snapshots in core.entity (and the relations to messages and projects) stay as the graph's history; the module no
-- longer writes them.
drop table mod_messenger.decision;
alter table mod_messenger.topic_meta drop column ai;
