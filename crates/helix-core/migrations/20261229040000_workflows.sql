-- Additive schema for Helix Workflows (Phase 1 MVP — Issue #366, Part of #372)
-- Creates Workspace-scoped `workflows` table and adds backward-compatible
-- nullable/defaulted workflow columns to `teamwork_runs` and `teamwork_tasks`.

CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'general',
    version INTEGER NOT NULL DEFAULT 1,
    mode TEXT NOT NULL DEFAULT 'strict',
    definition_yaml TEXT NOT NULL,
    source_kind TEXT NOT NULL DEFAULT 'workspace',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workflows_global_slug
    ON workflows(slug)
    WHERE project_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_workflows_project_slug
    ON workflows(project_id, slug)
    WHERE project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workflows_project_id
    ON workflows(project_id);

CREATE INDEX IF NOT EXISTS idx_workflows_updated_at
    ON workflows(updated_at DESC);

ALTER TABLE teamwork_runs ADD COLUMN workflow_id TEXT;
ALTER TABLE teamwork_runs ADD COLUMN workflow_slug TEXT;
ALTER TABLE teamwork_runs ADD COLUMN workflow_version INTEGER;
ALTER TABLE teamwork_runs ADD COLUMN workflow_inputs_json TEXT;
ALTER TABLE teamwork_runs ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'auto_dag';

CREATE INDEX IF NOT EXISTS idx_teamwork_runs_workflow_id
    ON teamwork_runs(workflow_id);

ALTER TABLE teamwork_tasks ADD COLUMN node_kind TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE teamwork_tasks ADD COLUMN node_config_json TEXT;
ALTER TABLE teamwork_tasks ADD COLUMN outputs_json TEXT;
ALTER TABLE teamwork_tasks ADD COLUMN output_schema_json TEXT;
ALTER TABLE teamwork_tasks ADD COLUMN loop_group_id TEXT;
ALTER TABLE teamwork_tasks ADD COLUMN loop_iteration INTEGER NOT NULL DEFAULT 0;
ALTER TABLE teamwork_tasks ADD COLUMN loop_max_iterations INTEGER;
ALTER TABLE teamwork_tasks ADD COLUMN gate_payload_json TEXT;

CREATE INDEX IF NOT EXISTS idx_teamwork_tasks_node_kind
    ON teamwork_tasks(run_id, node_kind);
