ALTER TABLE sessions ADD COLUMN config_overrides TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS agent_config_catalogs (
    agent_connection_id TEXT PRIMARY KEY REFERENCES agent_connections(id) ON DELETE CASCADE,
    options_json TEXT NOT NULL,
    available_commands_json TEXT NOT NULL DEFAULT '[]',
    supports_images INTEGER NOT NULL DEFAULT 0,
    supports_mcp_http INTEGER NOT NULL DEFAULT 0,
    probe_cwd TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL,
    fetched_at_ms INTEGER NOT NULL
);
