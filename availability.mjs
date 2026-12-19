import {decodeDekanatPage} from './dekanat-client.mjs';

const minute=60000;
const readState=db=>db.prepare('SELECT * FROM portal_health WHERE id=1').first();

export async function probe() {
  try {
    const r=await fetch('https://dekanat.lnu.edu.ua/cgi-bin/classman.cgi?n=999',{
      redirect:'manual',signal:AbortSignal.timeout(7000),cache:'no-store'
    });
    if (!r.ok) return 'HTTP_'+r.status;
    const html=decodeDekanatPage(await r.arrayBuffer());
    return /name\s*=\s*["']?user_name\b/i.test(html) && /name\s*=\s*["']?user_pwd\b/i.test(html)
      ? 'ok' : 'no_form';
  } catch(e) {
    return e.message==='DEKANAT_MAINTENANCE'?'maintenance':'network';
  }
}

export async function observe(db,reason,now) {
  const old=await readState(db);
  if (old.checked>=now) return old;
  const ok=reason==='ok';
  const failures=ok?0:old.failures+1;
  const state=ok?'up':reason==='maintenance'||failures>=2?'down':old.state;
  const resume=old.state==='down' && ok;
  // Transition and alert insertion are atomic via portal_transition.
  await db.prepare(`UPDATE portal_health SET state=?,reason=?,checked=?,failures=?,next_probe=?,
    changed=?, remaining=CASE WHEN ? THEN 20 WHEN ? THEN 0 ELSE remaining END,
    slot=CASE WHEN ? THEN ? ELSE slot END WHERE id=1 AND checked=?`)
    .bind(state,reason,now,failures,now+(failures===1 && state!=='down'?minute:5*minute)-5000,
      old.state===state?old.changed:now,Number(resume),Number(state==='down'),Number(resume),
      Math.floor(now/minute)%20,old.checked).run();
  if (resume) await db.prepare('UPDATE health SET streak=0,until_ms=0 WHERE id=1').run();
  return readState(db);
}

// Lease the oldest alert. Failed sends stay queued, including across restarts.
export async function notify(env,now) {
  if (!env.BOT_TOKEN || !env.ADMIN_USER_ID) return;
  const db=env.SYSTEM_DB;
  const row=await db.prepare(`UPDATE portal_alert SET retry_at=?,tries=tries+1
    WHERE id=(SELECT min(id) FROM portal_alert) AND retry_at<=? RETURNING *`)
    .bind(now+2*minute,now).first();
  if (!row) return;
  const time=new Date(row.created).toLocaleString('uk-UA',{timeZone:'Europe/Kyiv',dateStyle:'short',timeStyle:'short'});
  const text=(row.state==='down'
    ? '🔴 Деканат ЛНУ — '+(row.reason==='maintenance'?'технічні роботи':'сайт недоступний')+
      '. Фонові перевірки оцінок призупинено. Перевіряю доступність кожні 5 хвилин.'
    : '🟢 Деканат ЛНУ знову доступний. Форму входу відновлено. Розпочато поступову перевірку всіх підключених студентів.')+'\n'+time+' за Києвом';
  try {
    const r=await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendMessage',{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(7000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:env.ADMIN_USER_ID,text})
    });
    const body=await r.json();
    if (r.ok && body.ok) {
      await db.prepare('DELETE FROM portal_alert WHERE id=?').bind(row.id).run();
      return;
    }
    const delay=Math.max(Number(body.parameters?.retry_after)||0,Math.min(1800,60*2**Math.min(row.tries,5)));
    await db.prepare('UPDATE portal_alert SET retry_at=? WHERE id=?').bind(now+delay*1000,row.id).run();
  } catch { /* Lease expiry allows another delivery attempt without logging the token. */ }
}

export async function tick(env,now,dispatch) {
  const db=env.SYSTEM_DB;
  let state=await readState(db);
  if (state.next_probe<=now) {
    // Only one cron may probe in the same minute, even during a deployment.
    const claim=await db.prepare('UPDATE portal_health SET next_probe=? WHERE id=1 AND next_probe<=? RETURNING id')
      .bind(now+45000,now).first();
    if (!claim) return;
    state=await observe(db,await probe(),now);
  }
  await notify(env,now);
  if (state.state==='down') return;
  if (!state.remaining) return dispatch();
  const bucket=Math.floor(now/minute);
  if (state.last_dispatch>=bucket) return;
  const claim=await db.prepare('UPDATE portal_health SET last_dispatch=? WHERE id=1 AND last_dispatch<? AND remaining>0 RETURNING slot,changed')
    .bind(bucket,bucket).first();
  if (!claim) return;
  await dispatch(claim.slot);
  await db.prepare(`UPDATE portal_health SET remaining=remaining-1,slot=(slot+1)%20
     WHERE id=1 AND remaining>0 AND changed=? AND last_dispatch=?`).bind(claim.changed,bucket).run();
}

export async function paused(db) { return (await readState(db)).state==='down'; }

export async function trackChecks(env,users,now) {
  const db=env.SYSTEM_DB;
  if (users.some(u=>u.error==='DEKANAT_MAINTENANCE')) {
    await observe(db,'maintenance',now);
    await notify(env,now);
  }
  let samples=0, totalMs=0;
  for (const u of users) {
    if (u.error || u.skipped || u.partialFetch || !u.userId) continue;
    await db.prepare(`INSERT INTO grade_success(cache_key,checked) VALUES(?,?)
      ON CONFLICT(cache_key) DO UPDATE SET checked=max(checked,excluded.checked)`)
      .bind('dekanat_cache:'+u.userId,now).run();
    if (Number.isFinite(u.elapsedMs) && u.elapsedMs>=0) {
      samples++;
      totalMs+=u.elapsedMs;
    }
  }
  if (samples) {
    try {
      await db.prepare(`INSERT INTO grade_duration(hour,samples,total_ms) VALUES(?,?,?)
        ON CONFLICT(hour) DO UPDATE SET samples=samples+excluded.samples,total_ms=total_ms+excluded.total_ms`)
        .bind(Math.floor(now/3600000),samples,totalMs).run();
    } catch { console.warn('[monitor] duration unavailable'); }
  }
}

export async function dashboard(db,keys,now) {
  const state=await readState(db);
  const roster=keys.map(k=>k.replace(/^dekanat_creds:/,''));
  const coverage=await db.prepare(`WITH roster AS (SELECT DISTINCT value AS uid FROM json_each(?)),
    known(uid) AS (
      SELECT substr(cache_key,length('dekanat_cache:')+1) FROM grade_success
      UNION SELECT substr(state_key,length('dekanat_cache:')+1) FROM student_state WHERE state_key GLOB 'dekanat_cache:*'
    )
    SELECT count(*) AS total, count(a.uid) AS paused, count(g.checked) AS recent,
      (SELECT count(*) FROM known WHERE uid NOT IN (SELECT uid FROM roster)) AS disconnected
    FROM roster r LEFT JOIN dekanat_auth_state a ON a.uid=r.uid AND a.paused_at>0
    LEFT JOIN grade_success g ON g.cache_key='dekanat_cache:'||r.uid AND g.checked>=?`)
    .bind(JSON.stringify(roster),now-24*3600000).first();
  const hour=Math.floor(now/3600000);
  const duration=await db.prepare(`SELECT coalesce(sum(samples),0) AS samples,
    round(sum(total_ms)*1.0/sum(samples)) AS averageMs FROM grade_duration WHERE hour BETWEEN ? AND ?`)
    .bind(hour-hour%24,hour).first();
  const incidents=await db.prepare('SELECT started,ended,reason FROM portal_incidents ORDER BY started DESC LIMIT 10').all();
  const activity=await db.prepare('SELECT hour,checks,failures,sent FROM usage_hour WHERE hour BETWEEN ? AND ? ORDER BY hour')
    .bind(hour-23,hour).all();
  const alerts=await db.prepare('SELECT count(*) AS n FROM portal_alert').first();
  const errors=await db.prepare(`SELECT reason,sum(hits) AS n FROM grade_failures
    WHERE hour>=? GROUP BY reason ORDER BY n DESC LIMIT 4`).bind(Math.floor(now/86400000)*24).all();
  return {...state,...coverage,active:coverage.total-coverage.paused,...duration,
    incidents:incidents.results,activity:activity.results,pendingAlerts:alerts.n,errors:errors.results};
}
