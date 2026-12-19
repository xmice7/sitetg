CREATE TABLE IF NOT EXISTS student_state (
  state_key TEXT PRIMARY KEY NOT NULL,
  payload TEXT,
  expires_at INTEGER,
  modified_ms INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS student_store_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  ready INTEGER NOT NULL CHECK(ready IN (0,1))
);
INSERT OR IGNORE INTO student_store_config(id,ready) VALUES(1,0);
CREATE TABLE IF NOT EXISTS grade_failures (
  hour INTEGER NOT NULL,
  reason TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  hits INTEGER NOT NULL,
  PRIMARY KEY(hour,reason,attempt)
);
