CREATE TABLE "remediation_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"remediation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"approved_by" uuid,
	"approver_name" text NOT NULL,
	"role" text,
	"policy_rule_id" uuid,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "remediations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"website_id" uuid NOT NULL,
	"connection_id" uuid,
	"adapter" text NOT NULL,
	"title" text NOT NULL,
	"status" text NOT NULL,
	"ops" jsonb NOT NULL,
	"edits" jsonb NOT NULL,
	"refused" jsonb NOT NULL,
	"notes" jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"findings" jsonb NOT NULL,
	"proposed_by_kind" text NOT NULL,
	"proposed_by" text NOT NULL,
	"decision" jsonb NOT NULL,
	"job_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"snapshot" jsonb,
	"verification" jsonb,
	"preview" jsonb,
	"error" text,
	"reviewed_by" uuid,
	"review_note" text,
	"applied_at" timestamp with time zone,
	"rolled_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "site_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"website_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb NOT NULL,
	"live_verify" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
ALTER TABLE "remediation_approvals" ADD CONSTRAINT "remediation_approvals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "remediation_approvals" ADD CONSTRAINT "remediation_approvals_remediation_id_remediations_id_fk" FOREIGN KEY ("remediation_id") REFERENCES "public"."remediations"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "remediation_approvals" ADD CONSTRAINT "remediation_approvals_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "remediations" ADD CONSTRAINT "remediations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "remediations" ADD CONSTRAINT "remediations_website_id_websites_id_fk" FOREIGN KEY ("website_id") REFERENCES "public"."websites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "remediations" ADD CONSTRAINT "remediations_connection_id_site_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."site_connections"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "remediations" ADD CONSTRAINT "remediations_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "site_connections" ADD CONSTRAINT "site_connections_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "site_connections" ADD CONSTRAINT "site_connections_website_id_websites_id_fk" FOREIGN KEY ("website_id") REFERENCES "public"."websites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "site_connections" ADD CONSTRAINT "site_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
CREATE INDEX "remediation_approvals_r" ON "remediation_approvals" USING btree ("remediation_id");;
--> statement-breakpoint
CREATE INDEX "remediations_ws" ON "remediations" USING btree ("workspace_id","status","updated_at");;
--> statement-breakpoint
CREATE INDEX "remediations_website" ON "remediations" USING btree ("website_id","fingerprint");;
--> statement-breakpoint
CREATE UNIQUE INDEX "site_connections_website_uq" ON "site_connections" USING btree ("website_id");;
--> statement-breakpoint
CREATE INDEX "site_connections_ws" ON "site_connections" USING btree ("workspace_id");;
--> statement-breakpoint
-- Existing workspaces get the remediations budget that new workspaces get in bootstrap(): 0, so no change to a website is applied until an admin sets a limit.
INSERT INTO "resource_budgets" ("workspace_id", "kind", "limit")
SELECT w."id", 'remediations', 0 FROM "workspaces" w
WHERE NOT EXISTS (SELECT 1 FROM "resource_budgets" b WHERE b."workspace_id" = w."id" AND b."kind" = 'remediations');
