-- Zero-token conditional Captain wakeups (GitHub issue #106).
-- Extends captain_wakeups with optional local pre-check command evaluation so
-- Captains can poll external conditions at 0 LLM token cost and only wake ACP
-- when the condition matches or max_checks is exhausted.

ALTER TABLE captain_wakeups ADD COLUMN check_command TEXT;
ALTER TABLE captain_wakeups ADD COLUMN check_cwd TEXT;
ALTER TABLE captain_wakeups ADD COLUMN wake_on TEXT;
ALTER TABLE captain_wakeups ADD COLUMN last_check_output_hash TEXT;
ALTER TABLE captain_wakeups ADD COLUMN check_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE captain_wakeups ADD COLUMN max_checks INTEGER;
ALTER TABLE captain_wakeups ADD COLUMN check_timeout_seconds INTEGER;
