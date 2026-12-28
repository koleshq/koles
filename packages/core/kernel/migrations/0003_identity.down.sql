-- 0003_identity down (hand-written): drop the Better Auth tables and invites, restore account/tenant/membership
-- as 0001 left them. Fails on purpose if an 'admin' membership exists (the old check cannot hold it).
ALTER TABLE "core"."membership" DROP CONSTRAINT "membership_role_check", ADD CONSTRAINT "membership_role_check" CHECK ("role" in ('owner', 'member', 'guest'));
DROP TABLE "core"."invite";
DROP TABLE "core"."verification";
DROP TABLE "core"."session";
DROP TABLE "core"."auth_identity";
ALTER TABLE "core"."tenant" DROP CONSTRAINT "tenant_slug_check";
ALTER TABLE "core"."tenant" DROP CONSTRAINT "tenant_slug_key";
ALTER TABLE "core"."tenant" DROP COLUMN "slug";
DROP INDEX "core"."account_email_lower_key";
ALTER TABLE "core"."account" DROP COLUMN "updated_at";
ALTER TABLE "core"."account" DROP COLUMN "image";
ALTER TABLE "core"."account" DROP COLUMN "email_verified";
ALTER TABLE "core"."account" ADD CONSTRAINT "account_email_key" UNIQUE ("email");
