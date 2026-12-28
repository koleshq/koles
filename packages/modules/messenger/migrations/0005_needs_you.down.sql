-- 0005_needs_you down (hand-written): back to 0004 — the producer forgets whom its messages told. The inbox items it made
-- are the core's (core.inbox_item) and stay; only a later edit could tell the same person again.
drop table mod_messenger.asked;
