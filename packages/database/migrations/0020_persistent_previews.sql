CREATE TABLE "previews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"remediation_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"kind" text,
	"fingerprint" text NOT NULL,
	"holder" text,
	"host" text,
	"lease_until" timestamp with time zone,
	"generation" integer DEFAULT 0 NOT NULL,
	"adoptions" integer DEFAULT 0 NOT NULL,
	"dir" text,
	"url" text,
	"port" integer,
	"content_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"result" jsonb,
	"error" text,
	"requested_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
;
--> statement-breakpoint
ALTER TABLE "previews" ADD CONSTRAINT "previews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "previews" ADD CONSTRAINT "previews_remediation_id_remediations_id_fk" FOREIGN KEY ("remediation_id") REFERENCES "public"."remediations"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "previews" ADD CONSTRAINT "previews_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
CREATE INDEX "previews_remediation" ON "previews" USING btree ("remediation_id","created_at");;
--> statement-breakpoint
CREATE INDEX "previews_status_lease" ON "previews" USING btree ("status","lease_until");;
