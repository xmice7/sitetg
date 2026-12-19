// D1 is authoritative for these three families. A grade cache is one atomic
// envelope containing the last complete snapshot and its delivery outbox.
const families = /^(?:dekanat_cache|dekanat_known_grades|user_sync):[^:]+$/;

export function studentStore(db, fallback) {
  const revisions = new Map();
  const store = {
    isStudentKey: key => families.test(key),
    async get(key, ...args) {
      if (!families.test(key)) return fallback.get(key, ...args);
      const row = await db.prepare(
        'SELECT payload, expires_at, revision FROM student_state WHERE state_key=?'
      ).bind(key).first();
      revisions.set(key, row?.revision ?? -1);
      if (row) {
        if (row.expires_at != null && row.expires_at <= Math.floor(Date.now()/1000)) return null;
        return row.payload;
      }
      // Only during import. Never resurrect deleted/expired keys from old KV.
      const config = await db.prepare('SELECT ready FROM student_store_config WHERE id=1').first();
      if (!config) throw Error('D1_CONFIG');
      return config.ready ? null : fallback.get(key, ...args);
    },
    async put(key, payload, options) {
      if (!families.test(key)) return fallback.put(key, payload, options);
      const now = Date.now();
      const expires = options?.expiration ?? (options?.expirationTtl
        ? Math.floor(now/1000) + options.expirationTtl : null);
      // A concurrent refresh or logout must win over a stale in-flight read.
      const expected = revisions.get(key) ?? null;
      const saved = await db.prepare(`INSERT INTO student_state(state_key,payload,expires_at,modified_ms,revision)
        VALUES(?,?,?,?,1) ON CONFLICT(state_key) DO UPDATE SET
        payload=excluded.payload, expires_at=excluded.expires_at,
        modified_ms=excluded.modified_ms, revision=student_state.revision+1
        WHERE ? IS NULL OR student_state.revision=? RETURNING revision`)
        .bind(key,payload,expires,now,expected,expected).first();
      if (!saved) throw Error('D1_CONFLICT');
      revisions.set(key,saved.revision);
    },
    async delete(key) {
      if (!families.test(key)) return fallback.delete(key);
      // Keep a tombstone so delayed imports and in-flight fetches cannot restore the old data.
      revisions.delete(key);
      await store.put(key,null);
    },
    list: options => fallback.list(options)
  };
  return store;
}
