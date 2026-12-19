-- One-time migration for an existing system.sql installation without Firestore counters.
ALTER TABLE usage_hour ADD COLUMN fbRead INTEGER DEFAULT 0;
ALTER TABLE usage_hour ADD COLUMN fbWrite INTEGER DEFAULT 0;
ALTER TABLE usage_hour ADD COLUMN fbDelete INTEGER DEFAULT 0;
CREATE TABLE IF NOT EXISTS page_views (
 group_id TEXT NOT NULL, day TEXT NOT NULL, views INTEGER NOT NULL, PRIMARY KEY(group_id,day)
);

CREATE TABLE IF NOT EXISTS firebase_health (
 id INTEGER PRIMARY KEY, checked INTEGER NOT NULL, ok INTEGER NOT NULL, stage TEXT
);
