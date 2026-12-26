-- Persist latest conditional wakeup pre-check diagnostics (GitHub issue #133).
-- Stores last_check_exit_code and truncated last_check_stderr from both the
-- immediate dry-run validation on schedule and every subsequent pre-check run.

ALTER TABLE captain_wakeups ADD COLUMN last_check_exit_code INTEGER;
ALTER TABLE captain_wakeups ADD COLUMN last_check_stderr TEXT;
