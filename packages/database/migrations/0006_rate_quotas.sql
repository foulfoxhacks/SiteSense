CREATE TABLE "job_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rate_key" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "rate_key" text;;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "rate_limit" integer;;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "rate_period_ms" integer;;
--> statement-breakpoint
CREATE INDEX "job_claims_key_time" ON "job_claims" USING btree ("rate_key","claimed_at");;
