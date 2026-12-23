CREATE TABLE "conversion_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"type" text NOT NULL,
	"name" text,
	"path" text NOT NULL,
	"referrer_host" text,
	"visitor_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "conversion_funnels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"name" text NOT NULL,
	"steps" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "conversion_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"match" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "conversion_sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"website_id" uuid NOT NULL,
	"site_key" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"identity" text DEFAULT 'none' NOT NULL,
	"allowed_origins" jsonb NOT NULL,
	"retention_days" integer DEFAULT 180 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversion_sites_site_key_unique" UNIQUE("site_key")
);
;
--> statement-breakpoint
CREATE TABLE "experiment_exposures" (
	"workspace_id" uuid NOT NULL,
	"experiment_id" uuid NOT NULL,
	"visitor_id" text NOT NULL,
	"variant" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "experiment_exposures_experiment_id_visitor_id_pk" PRIMARY KEY("experiment_id","visitor_id")
);
;
--> statement-breakpoint
CREATE TABLE "experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"variants" jsonb NOT NULL,
	"goal_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
ALTER TABLE "conversion_events" ADD CONSTRAINT "conversion_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_events" ADD CONSTRAINT "conversion_events_site_id_conversion_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."conversion_sites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_funnels" ADD CONSTRAINT "conversion_funnels_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_funnels" ADD CONSTRAINT "conversion_funnels_site_id_conversion_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."conversion_sites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_goals" ADD CONSTRAINT "conversion_goals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_goals" ADD CONSTRAINT "conversion_goals_site_id_conversion_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."conversion_sites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_sites" ADD CONSTRAINT "conversion_sites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "conversion_sites" ADD CONSTRAINT "conversion_sites_website_id_websites_id_fk" FOREIGN KEY ("website_id") REFERENCES "public"."websites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "experiment_exposures" ADD CONSTRAINT "experiment_exposures_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "experiment_exposures" ADD CONSTRAINT "experiment_exposures_experiment_id_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."experiments"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_site_id_conversion_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."conversion_sites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_goal_id_conversion_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."conversion_goals"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
CREATE INDEX "conversion_events_site_time" ON "conversion_events" USING btree ("site_id","received_at");;
--> statement-breakpoint
CREATE INDEX "conversion_events_visitor" ON "conversion_events" USING btree ("site_id","visitor_id");;
--> statement-breakpoint
CREATE INDEX "conversion_funnels_site" ON "conversion_funnels" USING btree ("workspace_id","site_id");;
--> statement-breakpoint
CREATE INDEX "conversion_goals_site" ON "conversion_goals" USING btree ("workspace_id","site_id");;
--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_sites_website_uq" ON "conversion_sites" USING btree ("website_id");;
--> statement-breakpoint
CREATE INDEX "conversion_sites_ws" ON "conversion_sites" USING btree ("workspace_id");;
--> statement-breakpoint
CREATE INDEX "experiment_exposures_time" ON "experiment_exposures" USING btree ("experiment_id","first_seen_at");;
--> statement-breakpoint
CREATE UNIQUE INDEX "experiments_site_key_uq" ON "experiments" USING btree ("site_id","key");;
--> statement-breakpoint
CREATE INDEX "experiments_ws" ON "experiments" USING btree ("workspace_id");;
