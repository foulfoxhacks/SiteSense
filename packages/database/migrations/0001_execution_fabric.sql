CREATE TABLE "leases" (
	"name" text PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "workers" (
	"id" text PRIMARY KEY NOT NULL,
	"hostname" text NOT NULL,
	"pid" integer NOT NULL,
	"job_types" jsonb NOT NULL,
	"version" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"current_job_id" uuid,
	"jobs_succeeded" integer DEFAULT 0 NOT NULL,
	"jobs_failed" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_beat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stopped_at" timestamp with time zone
);
;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "idempotency_key" text;;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "concurrency_key" text;;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "concurrency_limit" integer DEFAULT 1 NOT NULL;;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "cancel_requested" boolean DEFAULT false NOT NULL;;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "started_at" timestamp with time zone;;
--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_idempotency_uq" ON "jobs" USING btree ("workspace_id","idempotency_key") WHERE "jobs"."idempotency_key" IS NOT NULL;;
--> statement-breakpoint
CREATE INDEX "jobs_concurrency" ON "jobs" USING btree ("concurrency_key","status");;
