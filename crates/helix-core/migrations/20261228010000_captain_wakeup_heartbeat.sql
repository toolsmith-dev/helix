-- Built-in Captain child-liveness heartbeat (GitHub issue #224).
-- Persists the last-seen child fingerprint snapshot plus per-condition
-- suppression/cooldown state so unchanged heartbeat checks stay silent (0 LLM
-- tokens, no loop-guard wake counter increment) and stuck children do not
-- re-wake Captain on every interval.

ALTER TABLE captain_wakeups ADD COLUMN stale_after_seconds INTEGER;
ALTER TABLE captain_wakeups ADD COLUMN cooldown_seconds INTEGER;
ALTER TABLE captain_wakeups ADD COLUMN heartbeat_snapshot TEXT;
ALTER TABLE captain_wakeups ADD COLUMN heartbeat_notified_key TEXT;
ALTER TABLE captain_wakeups ADD COLUMN heartbeat_notified_at DATETIME;
