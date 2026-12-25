-- Workspace Captain -> Project Captain hierarchical delegation links.
-- Keeps Project Captains as standalone Project Captains (parent_session_id remains NULL)
-- while tracking active/completed delegations for live visibility, rollup, and UI surfacing.

CREATE TABLE IF NOT EXISTS captain_delegations (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_captain_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    project_captain_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT,
    goal TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_captain_delegations_workspace
    ON captain_delegations (workspace_captain_session_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_captain_delegations_project_captain
    ON captain_delegations (project_captain_session_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_captain_delegations_project
    ON captain_delegations (project_id, status);
