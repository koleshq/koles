-- 0003_drop_roster down (hand-written): back to 0002 — the roster table comes back empty (ADR 0019 §3). The code before
-- 0019 fills it again as people open the space (`messenger.member.enter`) and then rewrites the public channels' audiences
-- without the members marker; until then a public channel is seen by the members listed in it.
CREATE TABLE "mod_messenger"."roster" (
	"tenant_id" uuid,
	"account_id" uuid,
	"entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roster_pkey" PRIMARY KEY("tenant_id","account_id")
);
