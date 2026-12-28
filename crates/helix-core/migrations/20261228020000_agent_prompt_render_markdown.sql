-- Opt-in markdown rendering for agent/MCP-authored user prompts.
-- Human UI-created automations and queued tasks keep the default (0, plain text).
ALTER TABLE automations ADD COLUMN render_markdown BOOLEAN NOT NULL DEFAULT 0;
ALTER TABLE queued_tasks ADD COLUMN render_markdown BOOLEAN NOT NULL DEFAULT 0;
