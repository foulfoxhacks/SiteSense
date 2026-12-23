-- Data migration (no schema change): workspaces created before RankSense get the default rule that lets
-- the scheduler run read-only Search Console syncs, the same rule new workspaces get in bootstrap().
-- Skipped for a workspace that already has any rule for gsc.sync, so a rule an admin set is kept.
INSERT INTO "policy_rules" ("workspace_id", "action_type", "effect", "max_risk", "description")
SELECT w."id", 'gsc.sync', 'allow', 'low', 'Scheduled Search Console syncs (read-only)'
FROM "workspaces" w
WHERE NOT EXISTS (SELECT 1 FROM "policy_rules" r WHERE r."workspace_id" = w."id" AND r."action_type" = 'gsc.sync');
