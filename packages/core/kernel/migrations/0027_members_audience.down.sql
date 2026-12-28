-- 0027_members_audience down (hand-written): back to 0026 (ADR 0019). The membership records of the journal go (the stream
-- before 0019 knows only entities and relations); read-only discussions lose the flag (they take messages again); the
-- members marker stays in audiences as data — the read rule before 0019 matches no account with it, so such an entity is
-- seen only by the people listed next to it (it narrows, it never widens).
delete from core.sync_log where kind = 'member';
ALTER TABLE "core"."sync_log" DROP CONSTRAINT "sync_log_kind_check", ADD CONSTRAINT "sync_log_kind_check" CHECK ("kind" in ('entity', 'relation'));
ALTER TABLE "core"."account" DROP CONSTRAINT "account_not_reserved";
ALTER TABLE "core"."discussion" DROP COLUMN "read_only";
