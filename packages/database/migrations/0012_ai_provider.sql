CREATE TABLE "ai_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connection_id" uuid,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"purpose" text NOT NULL,
	"prompt_hash" text NOT NULL,
	"outcome" text NOT NULL,
	"stop_reason" text,
	"error_type" text,
	"error_message" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_micro_usd" bigint DEFAULT 0 NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"request_id" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_connection_id_integrations_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."integrations"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "ai_calls" ADD CONSTRAINT "ai_calls_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;;
--> statement-breakpoint
CREATE INDEX "ai_calls_ws_time" ON "ai_calls" USING btree ("workspace_id","created_at");;
--> statement-breakpoint
-- Existing workspaces get the ai_cost_cents budget that new workspaces get in bootstrap() (0: AI calls are off until an admin sets a limit).
INSERT INTO "resource_budgets" ("workspace_id", "kind", "limit")
SELECT w."id", 'ai_cost_cents', 0 FROM "workspaces" w
WHERE NOT EXISTS (SELECT 1 FROM "resource_budgets" b WHERE b."workspace_id" = w."id" AND b."kind" = 'ai_cost_cents');
