CREATE TABLE "mod_journal"."page" (
	"id" uuid PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"kind" text DEFAULT 'page' NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL
);

CREATE UNIQUE INDEX "page_one_log" ON "mod_journal"."page" ("tenant_id") WHERE kind = 'log';
