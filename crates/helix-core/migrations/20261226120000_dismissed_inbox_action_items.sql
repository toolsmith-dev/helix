-- Persist dismissed Inbox 'Needs Attention' (actionNeeded) item IDs in SQLite
-- so dismissals sync across Desktop, Web, and Mobile clients (GitHub issue #107).

CREATE TABLE IF NOT EXISTS dismissed_inbox_action_items (
    item_id TEXT PRIMARY KEY NOT NULL,
    dismissed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
