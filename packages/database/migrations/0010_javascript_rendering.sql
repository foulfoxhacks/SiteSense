ALTER TABLE "crawls" ADD COLUMN "rendering" jsonb;;
--> statement-breakpoint
ALTER TABLE "websites" ADD COLUMN "render_js" boolean DEFAULT false NOT NULL;;
--> statement-breakpoint
ALTER TABLE "websites" ADD COLUMN "render_max_pages" integer DEFAULT 50 NOT NULL;;
--> statement-breakpoint
-- Existing workspaces get the render_pages budget that new workspaces get in bootstrap() (1,000 a day).
INSERT INTO "resource_budgets" ("workspace_id", "kind", "limit")
SELECT w."id", 'render_pages', 1000 FROM "workspaces" w
WHERE NOT EXISTS (SELECT 1 FROM "resource_budgets" b WHERE b."workspace_id" = w."id" AND b."kind" = 'render_pages');
