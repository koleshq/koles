-- 0016_graph down (hand-written): drop the relations table and the graph columns of core.entity and core.sync_log
-- (ADR 0018 §1: owner, root of visibility, class audiences; the stream's relation rows and visibility-through-root columns).
drop table core.relation;
alter table core.sync_log drop constraint sync_log_kind_check;
alter table core.sync_log drop column prev_deleted;
alter table core.sync_log drop column prev_acl_ref;
alter table core.sync_log drop column acl_ref;
alter table core.sync_log drop column kind;
drop index core.entity_owner;
drop index core.entity_page_acl;
drop index core.entity_page_type;
alter table core.entity drop constraint entity_acl_ref_fkey;
alter table core.entity drop constraint entity_owner_id_fkey;
alter table core.entity drop column class_audience;
alter table core.entity drop column acl_ref;
alter table core.entity drop column owner_id;
