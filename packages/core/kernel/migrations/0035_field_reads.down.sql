-- 0035_field_reads down (hand-written): the indexes of the audit of reads (ADR 0021) go; the rows stay.
DROP INDEX IF EXISTS "core"."audit_log_field_read_id";
DROP INDEX IF EXISTS "core"."audit_log_field_read_entity";
