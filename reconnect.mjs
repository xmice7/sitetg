// Only a confirmed rejection of saved credentials counts, once per scheduled round.
// No grade, credential, Telegram profile or upstream response is stored here.
export async function paused(db,uid) {
  const row=await db.prepare('SELECT paused_at FROM dekanat_auth_state WHERE uid=?').bind(String(uid)).first();
  return Boolean(row?.paused_at);
}

export async function eligible(db,keys) {
  if (!keys.length) return [];
  const ids=keys.map(key=>key.slice('dekanat_creds:'.length));
  const result=await db.prepare(`SELECT uid FROM dekanat_auth_state
    WHERE paused_at>0 AND uid IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all();
  const blocked=new Set(result.results.map(r=>r.uid));
  return keys.filter((_,i)=>!blocked.has(ids[i]));
}

export async function record(db,uid,round,rejected,now=Date.now()) {
  if (!Number.isSafeInteger(round) || round<=0 || !/^[1-9]\d*$/.test(uid)) return;
  await db.prepare(`INSERT INTO dekanat_auth_state(uid,failures,last_round)
    VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET
    failures=CASE WHEN excluded.failures=0 THEN 0 ELSE failures+1 END,
    paused_at=CASE WHEN excluded.failures=1 AND failures=2 THEN ? ELSE 0 END,
    notice=CASE WHEN excluded.failures=1 AND failures=2 THEN 'pending' ELSE 'none' END,
    last_round=excluded.last_round
    WHERE paused_at=0 AND last_round<excluded.last_round`)
    .bind(String(uid),Number(rejected),round,now).run();
}

// A timestamp fence prevents pre-login jobs from pausing a new connection.
export async function reset(db,uid,now=Date.now()) {
  await db.prepare(`INSERT INTO dekanat_auth_state(uid,last_round) VALUES(?,?)
    ON CONFLICT(uid) DO UPDATE SET last_round=max(last_round,excluded.last_round),
    failures=0,paused_at=0,notice='none',retry_at=0,attempts=0`).bind(String(uid),now).run();
}

const message='🔐 Потрібно перепідключити Деканат ЛНУ.\n\nПісля трьох невдалих входів автоматичні перевірки оцінок призупинено. Відкрий застосунок через Telegram → «Корисне» → «Мої бали» й увійди в Деканат повторно. Після успішного входу перевірки відновляться автоматично.\n\nВводь дані лише у формі входу. Не надсилай їх у чат.';

export async function deliver(env,now) {
  if (!env.BOT_TOKEN) return;
  const db=env.SYSTEM_DB;
  // Claim before sending. Never resend after an ambiguous timeout or lost ACK.
  // Only a confirmed Telegram rate rejection can requeue a notice.
  for(let i=0;i<4;i++) {
    const row=await db.prepare(`UPDATE dekanat_auth_state SET notice='claimed',attempts=attempts+1
      WHERE uid=(SELECT uid FROM dekanat_auth_state WHERE notice='pending' AND retry_at<=?
        AND paused_at>0 ORDER BY retry_at,paused_at LIMIT 1) AND notice='pending'
      RETURNING uid,paused_at,attempts`).bind(now).first();
    if(!row) break;
    let state='unknown', retry=0, limited=false;
    try {
      const res=await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{
        method:'POST',redirect:'manual',signal:AbortSignal.timeout(5000),
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({chat_id:row.uid,text:message})
      });
      const data=await res.json();
      if(res.ok && data.ok) state='sent';
      else if(data.ok===false) {
        limited=data.error_code===429;
        state=limited && row.attempts<3?'pending':'rejected';
        if(state==='pending') retry=Date.now()+1000*Math.max(60,Number(data.parameters?.retry_after)||0);
      }
    } catch { /* Telegram may already have accepted the message. */ }
    await db.prepare(`UPDATE dekanat_auth_state SET notice=?,retry_at=?
      WHERE uid=? AND paused_at=? AND notice='claimed'`).bind(state,retry,row.uid,row.paused_at).run();
    if(limited) break;
  }
}
