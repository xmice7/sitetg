CREATE TABLE IF NOT EXISTS usage_hour (
 hour INTEGER PRIMARY KEY, http INTEGER DEFAULT 0, cron INTEGER DEFAULT 0,
 queued INTEGER DEFAULT 0, consumed INTEGER DEFAULT 0, retried INTEGER DEFAULT 0,
 reads INTEGER DEFAULT 0, writes INTEGER DEFAULT 0, lists INTEGER DEFAULT 0,
 checks INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, sent INTEGER DEFAULT 0,
 fbRead INTEGER DEFAULT 0, fbWrite INTEGER DEFAULT 0, fbDelete INTEGER DEFAULT 0,
 lastCron INTEGER DEFAULT 0, lastCheck INTEGER DEFAULT 0, manual INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS health (
 id INTEGER PRIMARY KEY, streak INTEGER DEFAULT 0, until_ms INTEGER DEFAULT 0,
 webhook TEXT DEFAULT '', last_ok INTEGER DEFAULT 0
);
INSERT OR IGNORE INTO health(id) VALUES(1);
CREATE TABLE IF NOT EXISTS login_challenge (
 id TEXT PRIMARY KEY, proof TEXT NOT NULL, expires INTEGER NOT NULL, profile TEXT
);
CREATE INDEX IF NOT EXISTS login_expiry ON login_challenge(expires);

CREATE TABLE IF NOT EXISTS page_views (
 group_id TEXT NOT NULL, day TEXT NOT NULL, views INTEGER NOT NULL, PRIMARY KEY(group_id,day)
);

CREATE TABLE IF NOT EXISTS firebase_health (
 id INTEGER PRIMARY KEY, checked INTEGER NOT NULL, ok INTEGER NOT NULL, stage TEXT
);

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

CREATE TABLE IF NOT EXISTS portal_health (
 id INTEGER PRIMARY KEY CHECK(id=1),
 state TEXT NOT NULL DEFAULT 'unknown', reason TEXT NOT NULL DEFAULT '',
 checked INTEGER DEFAULT 0, changed INTEGER DEFAULT 0, next_probe INTEGER DEFAULT 0,
 failures INTEGER DEFAULT 0, remaining INTEGER DEFAULT 0, slot INTEGER DEFAULT 0,
 last_dispatch INTEGER DEFAULT 0
);
INSERT OR IGNORE INTO portal_health(id) VALUES(1);
CREATE TABLE IF NOT EXISTS portal_alert (
 id INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL, reason TEXT NOT NULL,
 created INTEGER NOT NULL, retry_at INTEGER DEFAULT 0, tries INTEGER DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS portal_transition AFTER UPDATE OF state ON portal_health
WHEN OLD.state <> NEW.state AND (NEW.state='down' OR OLD.state='down')
BEGIN
 INSERT INTO portal_alert(state,reason,created) VALUES(NEW.state,NEW.reason,NEW.changed);
END;
CREATE TABLE IF NOT EXISTS grade_success (
 cache_key TEXT PRIMARY KEY, checked INTEGER NOT NULL
);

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

CREATE TABLE IF NOT EXISTS grade_duration (
 hour INTEGER PRIMARY KEY, samples INTEGER NOT NULL, total_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS portal_incidents (
 started INTEGER PRIMARY KEY, ended INTEGER, reason TEXT NOT NULL
);
INSERT OR IGNORE INTO portal_incidents(started,reason)
 SELECT changed,reason FROM portal_health WHERE state='down';
CREATE TRIGGER IF NOT EXISTS portal_outage AFTER UPDATE OF state ON portal_health
WHEN OLD.state <> 'down' AND NEW.state='down'
BEGIN
 INSERT OR IGNORE INTO portal_incidents(started,reason) VALUES(NEW.changed,NEW.reason);
END;
CREATE TRIGGER IF NOT EXISTS portal_restored AFTER UPDATE OF state ON portal_health
WHEN OLD.state='down' AND NEW.state='up'
BEGIN
 UPDATE portal_incidents SET ended=NEW.changed WHERE ended IS NULL;
END;

CREATE TABLE IF NOT EXISTS grade_dispatch (
 uid TEXT PRIMARY KEY, dispatched INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grade_delivery (
 id TEXT PRIMARY KEY, lease INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0
);
