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
