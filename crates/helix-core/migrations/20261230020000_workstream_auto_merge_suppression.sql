-- Track manual workstream Reopen suppressions so list-time merged-PR auto-reconciliation
-- does not overwrite an explicit user reopen of a merged-done workstream.

ALTER TABLE sessions
    ADD COLUMN workstream_auto_merge_suppressed_at DATETIME;
