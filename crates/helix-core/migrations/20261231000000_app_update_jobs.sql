CREATE TABLE IF NOT EXISTS app_update_jobs (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    mechanism TEXT NOT NULL,
    current_version TEXT NOT NULL,
    target_version TEXT NOT NULL,
    status TEXT NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 0,
    force INTEGER NOT NULL DEFAULT 0,
    wait_for_idle INTEGER NOT NULL DEFAULT 0,
    requested_by_session_id TEXT,
    plan_json TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    relaunch_outcome TEXT,
    previous_version TEXT,
    new_version TEXT,
    process_instance TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_app_update_jobs_created_at
    ON app_update_jobs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_app_update_jobs_status
    ON app_update_jobs (status);

CREATE TABLE IF NOT EXISTS app_update_job_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    stage TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    percent INTEGER,
    message TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES app_update_jobs (id) ON DELETE CASCADE,
    UNIQUE (job_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_app_update_job_logs_job_seq
    ON app_update_job_logs (job_id, seq);
