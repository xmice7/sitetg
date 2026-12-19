// A six-digit code alone cannot redeem a browser session. Only its originating
// browser receives the independent proof. Redemption is a single atomic delete.
export async function issue(db, now = Date.now()) {
  const proof = crypto.randomUUID();
  for (let i=0;i<4;i++) {
    const code = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
    const inserted = await db.prepare('INSERT OR IGNORE INTO login_challenge(id,proof,expires) VALUES(?,?,?)')
      .bind(code,proof,now+600000).run();
    if (inserted.meta.changes) return {code,proof};
  }
  throw Error('Unable to reserve code');
}

export async function confirm(db,code,user) {
  const result = await db.prepare('UPDATE login_challenge SET profile=? WHERE id=? AND expires>? AND profile IS NULL')
    .bind(JSON.stringify(user),code,Date.now()).run();
  return result.meta.changes === 1;
}

export async function link(db,user) {
  const token = crypto.randomUUID();
  await db.prepare('INSERT INTO login_challenge(id,proof,expires,profile) VALUES(?,?,?,?)')
    .bind(token,'link',Date.now()+600000,JSON.stringify(user)).run();
  return token;
}

export async function redeem(db,id,proof) {
  if (typeof id !== 'string' || typeof proof !== 'string' || !id || !proof) return null;
  const row = await db.prepare('DELETE FROM login_challenge WHERE id=? AND proof=? AND expires>? AND profile IS NOT NULL RETURNING profile')
    .bind(id,proof,Date.now()).first();
  return row ? JSON.parse(row.profile) : null;
}
