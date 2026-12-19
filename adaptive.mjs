const minute=60000;
const nightMode=local=>local.hour>=1 && local.hour<8;
const prefix='dekanat_creds:';

// Leave headroom for retries, manual refreshes and delayed usage counters.
export function capacity(n,usage,local,slow=false,sweep=false) {
  const operations=Math.max(3*usage.queued,2*usage.queued+usage.consumed);
  const pressure=Math.max(usage.reads/100000,usage.writes/1000,usage.lists/1000,
    (usage.http+usage.cron+usage.consumed)/100000);
  const budget=Math.floor((9000-operations)/3);
  if (!n || budget<=0 || pressure>=0.95) return 0;
  const daytime=local.hour>=8 || local.hour===0;
  // Kyiv daytime ends at 01:00, before the 00:00 UTC quota reset.
  const left=(local.hour===0?1:25-local.hour)*60-local.minute;
  const reserve=Math.ceil(n/2);
  let pairs=Math.ceil(n/2);
  if (daytime) pairs=Math.min(pairs,Math.max(0,Math.floor(20*(budget-reserve)/left)));
  if (slow || pressure>=0.8) pairs=Math.ceil(pairs/(pressure>=0.9?4:2));
  if ((nightMode(local) || sweep) && !slow && pressure<0.8 && budget>reserve*2)
    return Math.min(5,budget,Math.ceil(n/40));
  // Spread fractional capacity evenly over 20 minutes. Bound upstream bursts.
  const i=local.minute%20;
  return Math.min(5,budget,Math.ceil((i+1)*pairs/20)-Math.ceil(i*pairs/20));
}

export function pick(rows,now,limit) {
  const age=now-40*minute;
  const overdue=r=>r.checked<=age;
  return rows.filter(r=>r.dispatched<=now-20*minute)
    .sort((a,b)=>Number(overdue(b))-Number(overdue(a)) ||
      a.dispatched-b.dispatched || a.checked-b.checked)
    .slice(0,limit);
}

export async function plan(db,keys,now,local,slot,recovery) {
  now=Math.floor(now/minute)*minute;
  const hour=Math.floor(now/3600000);
  const usage=await db.prepare(`SELECT sum(queued) queued,sum(consumed) consumed,
    sum(reads) reads,sum(writes) writes,sum(lists) lists,sum(http) http,sum(cron) cron,
    (SELECT until_ms FROM health WHERE id=1) until_ms FROM usage_hour WHERE hour BETWEEN ? AND ?`)
    .bind(hour-hour%24,hour).first();
  const ids=[...new Set(keys.map(k=>k.slice(prefix.length)))];
  const {results:rows}=await db.prepare(`SELECT r.value uid,coalesce(g.checked,0) checked,
    coalesce(d.dispatched,0) dispatched FROM json_each(?) r
    LEFT JOIN grade_dispatch d ON d.uid=r.value
    LEFT JOIN grade_success g ON g.cache_key='dekanat_cache:'||r.value
    LEFT JOIN dekanat_auth_state a ON a.uid=r.value WHERE coalesce(a.paused_at,0)=0 ORDER BY r.key`)
    .bind(JSON.stringify(ids)).all();
  const night=nightMode(local);
  const count=2*capacity(rows.length,usage,local,!recovery && !night && usage.until_ms>now,recovery);
  if (!count) return [];
  const selected=night || recovery
    ? rows.filter((_,i)=>i%20===slot).slice(0,count)
    : pick(rows,now,count);
  if (!selected.length) return [];
  const claimed=await db.prepare(`INSERT INTO grade_dispatch(uid,dispatched)
    SELECT value,? FROM json_each(?) WHERE NOT EXISTS
      (SELECT 1 FROM grade_dispatch WHERE dispatched=?)
    ON CONFLICT(uid) DO UPDATE SET dispatched=excluded.dispatched
    WHERE grade_dispatch.dispatched<=? RETURNING uid`)
    .bind(now,JSON.stringify(selected.map(r=>r.uid)),now,now-(night||recovery?1:20)*minute).all();
  const won=new Set(claimed.results.map(r=>r.uid));
  return selected.filter(r=>won.has(r.uid)).map(r=>prefix+r.uid);
}

// One sender owns each grade while Telegram and Web Push are in flight.
export async function deliver(db,uid,key,send,now=Date.now()) {
  const bytes=new TextEncoder().encode(JSON.stringify([String(uid),key]));
  const id=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
  const lease=now+90000;
  const claimed=await db.prepare(`INSERT INTO grade_delivery(id,lease) VALUES(?,?)
    ON CONFLICT(id) DO UPDATE SET lease=excluded.lease WHERE done<>1 AND lease<=? RETURNING done`)
    .bind(id,lease,now).first();
  if (!claimed) {
    const row=await db.prepare('SELECT done FROM grade_delivery WHERE id=?').bind(id).first();
    return {alreadySent:row?.done===1,subrequestsUsed:0};
  }
  const result=await send(claimed.done===2);
  const done=result.delivered || result.disabled || result.permanentFailure || result.alreadySent;
  // 2 keeps an accepted Web Push independent of a failed Telegram attempt.
  const state=done ? 1 : (result.pushDelivered || claimed.done===2 ? 2 : 0);
  await db.prepare('UPDATE grade_delivery SET done=?,lease=? WHERE id=? AND lease=?')
    .bind(state,now,id,lease).run();
  return result;
}
