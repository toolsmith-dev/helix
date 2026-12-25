-- Workstream lifecycle status and dismiss/archive support on sessions.

ALTER TABLE sessions
    ADD COLUMN workstream_status TEXT;

ALTER TABLE sessions
    ADD COLUMN workstream_dismissed_at DATETIME;

CREATE INDEX IF NOT EXISTS idx_sessions_workstream_dismissed
    ON sessions (parent_session_id, workstream_dismissed_at);
