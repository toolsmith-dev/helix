ALTER TABLE team_presets ADD COLUMN workflow_mode TEXT NOT NULL DEFAULT 'dynamic';
ALTER TABLE team_presets ADD COLUMN workflow_json TEXT;
ALTER TABLE teamwork_tasks ADD COLUMN rework_target_task_key TEXT;
