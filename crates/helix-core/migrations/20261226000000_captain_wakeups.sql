-- Helix-native non-blocking Captain wakeups & timers (GitHub issue #96).
-- Allows Captains to schedule follow-up checks in Helix's SQLite-backed scheduler
-- and immediately end their turn so the user chat remains idle and responsive.

CREATE TABLE IF NOT EXISTS captain_wakeups (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    dedupe_key TEXT,
    reason TEXT NOT NULL,
    fire_at DATETIME NOT NULL,
    interval_seconds INTEGER,
    max_fires INTEGER,
    fire_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_fired_at DATETIME
);

CREATE INDEX IF NOT EXISTS idx_captain_wakeups_status_fire_at
    ON captain_wakeups (status, fire_at);

CREATE INDEX IF NOT EXISTS idx_captain_wakeups_session_status_dedupe
    ON captain_wakeups (session_id, status, dedupe_key);
