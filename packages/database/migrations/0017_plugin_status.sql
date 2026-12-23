CREATE TABLE "plugin_status" (
	"id" text PRIMARY KEY NOT NULL,
	"process_id" text NOT NULL,
	"process_kind" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"mode" text NOT NULL,
	"decision" text NOT NULL,
	"detail" jsonb NOT NULL,
	"health" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
CREATE INDEX "plugin_status_name_idx" ON "plugin_status" USING btree ("name");;
