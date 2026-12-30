ALTER TABLE sessions ADD COLUMN original_agent_connection_id TEXT;
ALTER TABLE sessions ADD COLUMN fallback_skipped_reason TEXT;
ALTER TABLE sessions ADD COLUMN fallback_skipped_detail TEXT;
