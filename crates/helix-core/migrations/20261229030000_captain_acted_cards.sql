-- Persist acted/dismissed Captain milestone/alert cards in SQLite so acted
-- state and chosen action labels sync across Desktop, Web, and Mobile devices.

CREATE TABLE IF NOT EXISTS captain_acted_cards (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    acted_at INTEGER NOT NULL,
    selected_label TEXT,
    PRIMARY KEY (session_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_captain_acted_cards_session
    ON captain_acted_cards (session_id, acted_at DESC);

-- Reconcile any notifications previously dismissed only in dismissed_inbox_action_items.
UPDATE notifications
SET dismissed_at = COALESCE(dismissed_at, CURRENT_TIMESTAMP),
    read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
WHERE dismissed_at IS NULL
  AND EXISTS (
      SELECT 1 FROM dismissed_inbox_action_items d
      WHERE d.item_id = 'notif:' || notifications.id
  );

-- Backfill historical acted/dismissed Captain cards from notifications that are
-- already dismissed (or info-urgency notifications already marked read) so older
-- cards outside the recent list_notifications window never resurface on Mobile.
INSERT OR IGNORE INTO captain_acted_cards (session_id, message_id, acted_at, selected_label)
SELECT
    COALESCE(
        NULLIF(TRIM(json_extract(n.action_payload_json, '$.captainSessionId')), ''),
        n.session_id
    ) AS session_id,
    TRIM(json_extract(n.action_payload_json, '$.messageId')) AS message_id,
    COALESCE(
        CAST(strftime('%s', COALESCE(n.dismissed_at, n.read_at, n.created_at)) AS INTEGER) * 1000,
        0
    ) AS acted_at,
    NULL AS selected_label
FROM notifications n
WHERE n.action_payload_json IS NOT NULL
  AND json_valid(n.action_payload_json)
  AND NULLIF(TRIM(json_extract(n.action_payload_json, '$.messageId')), '') IS NOT NULL
  AND COALESCE(
        NULLIF(TRIM(json_extract(n.action_payload_json, '$.captainSessionId')), ''),
        n.session_id
      ) IS NOT NULL
  AND (
      n.dismissed_at IS NOT NULL
      OR (n.urgency = 'info' AND n.read_at IS NOT NULL)
  );
