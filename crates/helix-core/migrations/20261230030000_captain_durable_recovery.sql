-- Durable in-flight turn tracking and crash-loop protection on sessions
ALTER TABLE sessions ADD COLUMN active_turn_started_at DATETIME;
ALTER TABLE sessions ADD COLUMN interrupted_turn_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN last_interrupted_at DATETIME;
CREATE INDEX IF NOT EXISTS idx_sessions_active_turn_started_at ON sessions(active_turn_started_at);

-- Durable Captain child-event queue for crash/restart resilience
CREATE TABLE IF NOT EXISTS captain_pending_events (
    id TEXT PRIMARY KEY NOT NULL,
    captain_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    child_session_id TEXT NOT NULL,
    event_kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    delivered_at DATETIME,
    acknowledged_at DATETIME
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_captain_pending_events_pending_dedupe
    ON captain_pending_events(captain_session_id, child_session_id, event_kind)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_captain_pending_events_captain_status
    ON captain_pending_events(captain_session_id, status, created_at);
