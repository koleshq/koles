-- 0018_discussion down (hand-written): drop the discussion tables (ADR 0018 §2) — messages, their reactions and
-- revisions first, then the discussions they belong to. Their graph entities (core.discussion / core.message rows of
-- core.entity) are not dropped here: they are data of core.entity, which older migrations own.
drop table core.message_revision;
drop table core.message_reaction;
drop table core.message;
drop table core.discussion;
