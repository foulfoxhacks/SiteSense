CREATE TABLE "backlinks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"website_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	"source_url" text NOT NULL,
	"target_url" text NOT NULL,
	"anchor_text" text,
	"nofollow" boolean DEFAULT false NOT NULL,
	"last_crawl_id" uuid NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lost_at" timestamp with time zone
);
;
--> statement-breakpoint
CREATE TABLE "competitor_crawls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"competitor_id" uuid NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"start_url" text NOT NULL,
	"pages_crawled" integer DEFAULT 0 NOT NULL,
	"stopped_reason" text,
	"robots_status" integer,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
;
--> statement-breakpoint
CREATE TABLE "competitor_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"crawl_id" uuid NOT NULL,
	"url" text NOT NULL,
	"final_url" text NOT NULL,
	"status" integer,
	"title" text,
	"h1" text,
	"word_count" integer,
	"blocked_by_robots" boolean DEFAULT false NOT NULL,
	"error" text,
	"terms" jsonb DEFAULT '[]'::jsonb NOT NULL
);
;
--> statement-breakpoint
CREATE TABLE "competitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"website_id" uuid NOT NULL,
	"url" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"allow_private_network" boolean DEFAULT false NOT NULL,
	"crawl_max_pages" integer DEFAULT 100 NOT NULL,
	"crawl_max_depth" integer DEFAULT 5 NOT NULL,
	"crawl_delay_ms" integer DEFAULT 1000 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
;
--> statement-breakpoint
ALTER TABLE "backlinks" ADD CONSTRAINT "backlinks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "backlinks" ADD CONSTRAINT "backlinks_website_id_websites_id_fk" FOREIGN KEY ("website_id") REFERENCES "public"."websites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "competitor_crawls" ADD CONSTRAINT "competitor_crawls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "competitor_crawls" ADD CONSTRAINT "competitor_crawls_competitor_id_competitors_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitors"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "competitor_pages" ADD CONSTRAINT "competitor_pages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "competitor_pages" ADD CONSTRAINT "competitor_pages_crawl_id_competitor_crawls_id_fk" FOREIGN KEY ("crawl_id") REFERENCES "public"."competitor_crawls"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "competitors" ADD CONSTRAINT "competitors_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
ALTER TABLE "competitors" ADD CONSTRAINT "competitors_website_id_websites_id_fk" FOREIGN KEY ("website_id") REFERENCES "public"."websites"("id") ON DELETE cascade ON UPDATE no action;;
--> statement-breakpoint
CREATE UNIQUE INDEX "backlinks_uq" ON "backlinks" USING btree ("website_id","source_kind","source_url","target_url");;
--> statement-breakpoint
CREATE INDEX "backlinks_ws_site" ON "backlinks" USING btree ("workspace_id","website_id");;
--> statement-breakpoint
CREATE INDEX "backlinks_source" ON "backlinks" USING btree ("source_kind","source_id");;
--> statement-breakpoint
CREATE INDEX "competitor_crawls_comp" ON "competitor_crawls" USING btree ("workspace_id","competitor_id","started_at");;
--> statement-breakpoint
CREATE UNIQUE INDEX "competitor_pages_uq" ON "competitor_pages" USING btree ("crawl_id","url");;
--> statement-breakpoint
CREATE INDEX "competitor_pages_ws" ON "competitor_pages" USING btree ("workspace_id");;
--> statement-breakpoint
CREATE INDEX "competitors_ws" ON "competitors" USING btree ("workspace_id");;
--> statement-breakpoint
CREATE UNIQUE INDEX "competitors_site_url_uq" ON "competitors" USING btree ("website_id","url");;
