-- 0005_session_reauth down (hand-written): drop the sign-in proof time of sessions.
ALTER TABLE "core"."session" DROP COLUMN "verified_at";
