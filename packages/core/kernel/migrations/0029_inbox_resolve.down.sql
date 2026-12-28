-- 0029_inbox_resolve down (hand-written): back to 0028 (ADR 0020). A withdrawn item is already archived (out of every
-- bootstrap); before 0020 the state did not exist, so it becomes `done` and stays archived. The producer's mark goes. The
-- dedup key is one namespace again: of two producers' waiting items with an equal key for one person, the older is
-- handled (`done`) so the older unique index can be built — its graph snapshot keeps the earlier state until it next
-- changes (a rollback is a dev operation; nothing is lost, the item is in Done).
update core.inbox_item set state = 'done' where state = 'withdrawn';
update core.inbox_item i set state = 'done', later_until = null, state_at = now()
 where i.dedup_key is not null and i.state in ('open', 'later') and i.archived_at is null
   and exists (select 1 from core.inbox_item j where j.tenant_id = i.tenant_id and j.recipient_id = i.recipient_id and j.dedup_key = i.dedup_key
                 and j.state in ('open', 'later') and j.archived_at is null and (j.created_at, j.id) > (i.created_at, i.id));
ALTER TABLE "core"."inbox_item" DROP CONSTRAINT "inbox_item_state_check", ADD CONSTRAINT "inbox_item_state_check" CHECK ("state" in ('open', 'later', 'done', 'not_for_me'));
ALTER TABLE "core"."inbox_item" DROP CONSTRAINT "inbox_item_withdrawn_check";
DROP INDEX "core"."inbox_item_waiting";
DROP INDEX "core"."inbox_item_dedup";
CREATE UNIQUE INDEX "inbox_item_dedup" ON "core"."inbox_item" ("tenant_id","recipient_id","dedup_key") WHERE dedup_key is not null and state in ('open', 'later') and archived_at is null;
ALTER TABLE "core"."inbox_item" DROP COLUMN "resolved_by";
