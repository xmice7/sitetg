CREATE TABLE IF NOT EXISTS dekanat_auth_state (
 uid TEXT PRIMARY KEY,
 failures INTEGER NOT NULL DEFAULT 0 CHECK(failures BETWEEN 0 AND 3),
 last_round INTEGER NOT NULL,
 paused_at INTEGER NOT NULL DEFAULT 0,
 notice TEXT NOT NULL DEFAULT 'none',
 retry_at INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reconnect_pending ON dekanat_auth_state(retry_at)
 WHERE notice='pending';
