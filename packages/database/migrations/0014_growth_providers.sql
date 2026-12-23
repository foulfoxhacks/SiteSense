CREATE TABLE "chat_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"event" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"http_status" integer,
	"error" text,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone
);
;
--> statement-breakpoint
CREATE TABLE "github_repo_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"integration_id" uuid,
	"repo" text NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stars" integer NOT NULL,
	"forks" integer NOT NULL,
	"watchers" integer NOT NULL,
	"open_issues_and_prs" integer NOT NULL,
	"releases" integer NOT NULL,
	"releases_capped" boolean DEFAULT false NOT NULL,
	"latest_release" jsonb,
	"issues_opened" integer NOT NULL,
	"issues_closed" integer NOT NULL,
	"period_days" integer NOT NULL
);
;
--> statement-breakpoint
ALTER TABLE "chat_deliveries" ADD CONSTRAINT "chat_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "chat_deliveries" ADD CONSTRAINT "chat_deliveries_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "github_repo_snapshots" ADD CONSTRAINT "github_repo_snapshots_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "github_repo_snapshots" ADD CONSTRAINT "github_repo_snapshots_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integrations"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
CREATE INDEX "chat_deliveries_conn" ON "chat_deliveries" USING btree ("integration_id","created_at");;
--> statement-breakpoint
CREATE INDEX "chat_deliveries_ws" ON "chat_deliveries" USING btree ("workspace_id","created_at");;
--> statement-breakpoint
CREATE INDEX "github_snapshots_repo" ON "github_repo_snapshots" USING btree ("workspace_id","repo","observed_at");;
--> statement-breakpoint
-- Existing workspaces get the rule new workspaces get in bootstrap(): daily GitHub readings (read-only) may run without approval.
INSERT INTO "policy_rules" ("workspace_id", "action_type", "effect", "max_risk", "description")
SELECT w."id", 'github.collect', 'allow', 'low', 'Daily GitHub repository readings (read-only)' FROM "workspaces" w
WHERE NOT EXISTS (SELECT 1 FROM "policy_rules" r WHERE r."workspace_id" = w."id" AND r."action_type" = 'github.collect');
