-- 0033_fields down (hand-written): back to 0032 (ADR 0018 §5–6) — the admins' field classes and the groups of modules go.
DROP INDEX "core"."group_member_account";
DROP INDEX "core"."field_class_override_pending";
DROP INDEX "core"."audit_log_field_read";
DROP TABLE "core"."group_member";
DROP TABLE "core"."field_class_override";
