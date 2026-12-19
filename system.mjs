import { studentStore } from './student-state.mjs';
// Counts belong to a single invocation. Never persist student IDs or payloads here.
const counters = ['http','cron','queued','consumed','retried','reads','writes','lists','checks','failures','sent','manual','fbRead','fbWrite','fbDelete'];
const columns = [...counters, 'lastCron','lastCheck'];
const upsert = `INSERT INTO usage_hour(hour,${columns}) VALUES(?,${columns.map(()=>'?')})
  ON CONFLICT(hour) DO UPDATE SET ${counters.map(k=>k+'='+k+'+excluded.'+k)},
  lastCron=max(lastCron,excluded.lastCron), lastCheck=max(lastCheck,excluded.lastCheck)`;

function track(binding, methods, m) {
  if (!binding) return binding;
  return new Proxy(binding, {get(target,key) {
    const fn = target[key];
    if (typeof fn !== 'function') return fn;
    if (!Object.hasOwn(methods,key)) return fn.bind(target);
    return async (...args) => {
      const result = await fn.apply(target,args);
      m[methods[key]] += Array.isArray(args[0]) ? args[0].length : 1;
      return result;
    };
  }});
}

export async function measured(kind, env, ctx, run) {
  if (!env.SYSTEM_DB && env.STUDENT_STORAGE === 'd1') throw Error('D1_CONFIG');
  if (!env.SYSTEM_DB) return run(env);
  const now = Date.now();
  const m = Object.fromEntries(columns.map(k=>[k,0]));
  m[kind] = 1;
  if (kind === 'cron') m.lastCron = now;
  const scoped = Object.create(env);
  Object.assign(scoped, {
    metrics: m,
    PREFS_KV: track(env.PREFS_KV,{get:'reads',put:'writes',list:'lists'},m),
    GRADE_CHECKS: track(env.GRADE_CHECKS,{send:'queued',sendBatch:'queued'},m)
  });
  if (env.STUDENT_STORAGE === 'd1') scoped.PREFS_KV = studentStore(env.SYSTEM_DB, scoped.PREFS_KV);
  try { return await run(scoped); }
  finally {
    const save = env.SYSTEM_DB.prepare(upsert).bind(Math.floor(now/3600000),...columns.map(k=>m[k]))
      .run().catch(()=>console.warn('[system] metric write failed'));
    if (ctx?.waitUntil) ctx.waitUntil(save); else await save;
  }
}

export async function snapshot(db) {
  const hour = Math.floor(Date.now()/3600000);
  const start = hour - hour % 24;
  const totals = await db.prepare(`SELECT ${counters.map(k=>'coalesce(sum('+k+'),0) AS '+k)}
    FROM usage_hour WHERE hour >= ?`).bind(start).first();
  const last = await db.prepare('SELECT max(lastCron) lastCron, max(lastCheck) lastCheck FROM usage_hour WHERE hour>=?').bind(hour-24).first();
  return {...totals,...last,...await health(db), since:start*3600000, now:Date.now()};
}

export async function health(db) {
  if (!db) return {};
  return db.prepare('SELECT streak,until_ms,last_ok FROM health WHERE id=1').first();
}

export async function report(db, failed, now = Date.now()) {
  if (!db) return;
  if (!failed) return db.prepare('UPDATE health SET streak=0, until_ms=0,last_ok=? WHERE id=1').bind(now).run();
  return db.prepare(`UPDATE health SET streak=min(6,streak+1),
    until_ms=CASE WHEN streak>=1 THEN ?+min(900000,60000*(1 << streak)) ELSE 0 END
    WHERE id=1`).bind(now).run();
}

// Configure only the existing HTTPS Telegram endpoint on this Worker. Never log the URL or token.
export async function maintenance(env, now) {
  const db = env.SYSTEM_DB;
  if (!db) return;
  if (Math.floor(now/60000)%10 === 0) {
    await db.prepare('DELETE FROM login_challenge WHERE expires<=?').bind(now).run();
    if (env.STUDENT_STORAGE === 'd1' && Math.floor(now/60000)%1440 === 0) {
      await db.prepare('UPDATE student_state SET payload=NULL, expires_at=NULL, revision=revision+1 WHERE expires_at<=?').bind(Math.floor(now/1000)).run();
    }
    await db.prepare('DELETE FROM grade_failures WHERE hour<?').bind(Math.floor(now/3600000)-24*31).run();
    await db.prepare('DELETE FROM usage_hour WHERE hour<?').bind(Math.floor(now/3600000)-24*31).run();
  }
  if (env.ADAPTIVE_CHECKS==='enabled' && Math.floor(now/60000)%1440===0) {
    await db.prepare('DELETE FROM grade_delivery WHERE lease<?').bind(now-180*86400000).run();
    await db.prepare('DELETE FROM grade_dispatch WHERE dispatched<?').bind(now-7*86400000).run();
    await db.prepare('DELETE FROM grade_duration WHERE hour<?').bind(Math.floor(now/3600000)-24*31).run();
  }
  if (!env.WEBHOOK_SECRET || !env.BOT_TOKEN) return;
  const version = env.HOOK_VERSION;
  if (!version || (await db.prepare('SELECT webhook FROM health WHERE id=1').first()).webhook === version) return;
  // Store only a diagnostic step, never the URL, credentials or Telegram payload.
  let stage = 'init';
  const api = async (method, params) => {
    stage = method;
    const res = await fetch('https://api.telegram.org/bot'+env.BOT_TOKEN+'/'+method,{
      method:'POST', redirect:'manual',headers:{'Content-Type':'application/json'},body:JSON.stringify(params)
    });
    stage = method + '-' + res.status;
    const reply = await res.json();
    if (!reply.ok) throw Error('Webhook configuration failed');
    return reply.result;
  };
  try {
    const info = await api('getWebhookInfo',{});
    stage = info.url ? 'invalid-url' : 'absent';
    const url = new URL(info.url);
    stage = info.has_custom_certificate ? 'custom-certificate' : 'different-origin';
    if (url.origin !== new URL(env.WORKER_URL).origin || url.protocol !== 'https:' || info.has_custom_certificate)
      throw Error('Unexpected webhook configuration');
    await api('setWebhook',{url:info.url, secret_token:env.WEBHOOK_SECRET,
      max_connections:info.max_connections,allowed_updates:info.allowed_updates,drop_pending_updates:false});
  } catch {
    await db.prepare('UPDATE health SET webhook=? WHERE id=1').bind('error:'+stage).run();
    throw Error('Webhook configuration failed');
  }
  await db.prepare('UPDATE health SET webhook=? WHERE id=1').bind(version).run();
}

// Never persist identifiers, upstream HTML, session parameters or exception text.
export function failureCode(user) {
  if (user.partialFetch) return 'PARTIAL_'+(user.stage==='summary'?'SUMMARY':user.stage==='journal'?'JOURNAL':'SUBJECT');
  const error = user.error;
  if (['AUTH_INVALID_CREDENTIALS','STUDY_PLAN_UNAVAILABLE','SUBREQUEST_BUDGET','DEKANAT_UNAVAILABLE',
       'DEKANAT_SERVER_ERROR','DEKANAT_MAINTENANCE','PLAN_NO_SESSION','PLAN_SECTION','PLAN_EMPTY','PLAN_ELECTIVE',
       'PLAN_URL','PLAN_ROWS','PLAN_YEAR','MISSING_CREDENTIALS','CREDENTIAL_DECODE','D1_CONFLICT'].includes(error)) return error;
  if (/^(LOGIN|INIT|REDIRECT|PLAN|JOURNAL|SUBJECT|SUMMARY)_(HTTP_[1-5]\d\d|TIMEOUT|NETWORK|SERVER|PARSE|TYPE|REFERENCE|OTHER)$/.test(error)) return error;
  return 'OTHER';
}

export async function recordFailures(db,users,attempt) {
  const counts=new Map();
  for (const user of users) {
    if (!user.error && !user.partialFetch) continue;
    const reason=failureCode(user);
    counts.set(reason,(counts.get(reason)||0)+1);
  }
  for (const [reason,n] of counts) {
    await db.prepare(`INSERT INTO grade_failures(hour,reason,attempt,hits) VALUES(?,?,?,?)
      ON CONFLICT(hour,reason,attempt) DO UPDATE SET hits=hits+excluded.hits`)
      .bind(Math.floor(Date.now()/3600000),reason,attempt>1?2:1,n).run();
  }
}
