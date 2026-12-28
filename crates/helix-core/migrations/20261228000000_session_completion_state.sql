ALTER TABLE sessions ADD COLUMN completion_state TEXT;
ALTER TABLE sessions ADD COLUMN completion_error TEXT;
ALTER TABLE sessions ADD COLUMN failure_category TEXT;
ALTER TABLE sessions ADD COLUMN resolved_model TEXT;
ALTER TABLE sessions ADD COLUMN resolved_mode TEXT;
ALTER TABLE sessions ADD COLUMN resolved_thought_level TEXT;
ALTER TABLE sessions ADD COLUMN resolved_effort_level TEXT;
ALTER TABLE sessions ADD COLUMN resolved_context_mode TEXT;
CREATE INDEX IF NOT EXISTS idx_sessions_completion_state ON sessions(completion_state);
