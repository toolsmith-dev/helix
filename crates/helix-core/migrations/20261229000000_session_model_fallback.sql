ALTER TABLE sessions ADD COLUMN active_model TEXT;
ALTER TABLE sessions ADD COLUMN fallback_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN fallback_reason TEXT;
ALTER TABLE sessions ADD COLUMN original_model TEXT;
ALTER TABLE sessions ADD COLUMN fallback_disabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN fallback_models_override TEXT;
