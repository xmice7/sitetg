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
