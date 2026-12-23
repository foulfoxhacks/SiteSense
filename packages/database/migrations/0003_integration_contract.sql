CREATE TABLE "integration_health" (
	"workspace_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"connection_id" text NOT NULL,
	"ok" boolean NOT NULL,
	"state" text NOT NULL,
	"detail" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_health_provider_connection_id_pk" PRIMARY KEY("provider","connection_id")
);
;
--> statement-breakpoint
DROP INDEX "integrations_ws_provider_uq";;
--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "label" text DEFAULT '' NOT NULL;;
--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;;
--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "created_by" uuid;;
--> statement-breakpoint
ALTER TABLE "integration_health" ADD CONSTRAINT "integration_health_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
CREATE INDEX "integration_health_ws" ON "integration_health" USING btree ("workspace_id");;
--> statement-breakpoint
CREATE INDEX "integrations_ws_provider" ON "integrations" USING btree ("workspace_id","provider");;
