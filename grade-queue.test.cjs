const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = require('./worker-fixture.cjs')
  .replace('export default {', 'globalThis.worker = {');

function runtime() {
  const ctx = {...require('./grades-parser.mjs'),system:require('./system.mjs'),login:require('./login.mjs'),console, TextDecoder, TextEncoder, URL, URLSearchParams, AbortSignal, crypto,
    fetch: async () => { throw Error('No live requests in tests'); }};
  vm.runInNewContext(source, ctx);
  return ctx;
}

test('78 students each get 51 daytime slots and 2 night slots on a normal Kyiv day', async () => {
  const api = runtime();
  const roster = Array.from({length:78}, (_, i) => 'dekanat_creds:' + i);
  api.getDekanatCredsKeyList = async () => roster;
  const times = new Map(roster.map(key => [key, []]));
  let jobs = 0, minute = 0, writes = 0;
  const env = {
    PREFS_KV: {put: async () => { writes++; }},
    GRADE_CHECKS: {sendBatch: async batch => {
      assert.ok(batch.length <= 2);
      for (const {body, delaySeconds} of batch) {
        jobs++;
        assert.ok(body.keys.length <= 2);
        for (const key of body.keys) times.get(key).push(minute * 60 + delaySeconds);
      }
    }}
  };
  for (; minute < 1440; minute++) {
    const scheduledTime = Date.parse('2026-12-19T08:00:00+02:00') + minute * 60000;
    await api.worker.scheduled({scheduledTime}, env, {});
  }
  assert.equal(writes, 8);
  assert.equal(jobs, 2120);
  assert.ok(jobs * 4 < 10000);
  for (const slots of times.values()) {
    assert.equal(slots.length, 53);
    for (let i = 1; i < 51; i++) assert.equal(slots[i] - slots[i-1], 1200);
    assert.equal(slots[52] - slots[51], 210 * 60);
  }
});

function fixture() {
  const db = new Map();
  const env = {BOT_TOKEN:'mock', PREFS_KV: {
    get: async k => db.get(k) ?? null,
    put: async (k,v) => db.set(k,v)
  }};
  const data = n => ({subjects:[{subject:'math', grades:Array.from({length:n}, (_, i) =>
    ({value:i+1, category:'test', date:''}))}]});
  return {env, db, data};
}

test('first grade after an empty journal retries across restarts even after push and manual view', async () => {
  const {env, db, data} = fixture();
  let api = runtime();
  await api.syncGradeNotifications(env,'42',null,data(0),{count:0});
  const read = () => JSON.parse(db.get('dekanat_cache:42'));
  api.notifyTelegramNewGrade = async () => ({delivered:false, pushDelivered:true, subrequestsUsed:2});
  await api.syncGradeNotifications(env,'42',read(),data(1),{count:0});
  assert.equal(read().pending.length, 1);
  api = runtime();
  let sent = 0;
  api.notifyTelegramNewGrade = async (_, id, grade) => {
    assert.equal(grade.skipPush, true);
    sent++;
    return {delivered:true, subrequestsUsed:1};
  };
  await api.syncGradeNotifications(env,'42',read(),data(1),{count:0},[read().pending[0].gradeKey]);
  assert.equal(read().pending.length, 0);
  await api.syncGradeNotifications(env,'42',read(),data(1),{count:0});
  assert.equal(sent, 1);
});

test('notification burst stays within budget and carries over unsent items', async () => {
  const api = runtime();
  const {env,db,data} = fixture();
  const count = {count:42};
  api.notifyTelegramNewGrade = async () => ({delivered:true,subrequestsUsed:2});
  await api.syncGradeNotifications(env,'7',{data:data(0)},data(6),count);
  assert.equal(count.count,46);
  const cached = JSON.parse(db.get('dekanat_cache:7'));
  assert.equal(cached.pending.length,4);
  const next = await api.syncGradeNotifications(env,'7',cached,data(6),{count:0});
  assert.equal(next.pendingCount,0);
});

test('queue retries a pair in reverse when its budget is exhausted', async () => {
  const api = runtime();
  const {env,data} = fixture();
  const seen = [];
  api.decryptDekanatCreds = async key => ({creds:{user_name:key,user_pwd:'mock'},wasEncrypted:true});
  env.PREFS_KV.get = async key => key.startsWith('dekanat_creds:') ? key : null;
  api.fetchDekanatGrades = async (name, pwd, {subreqCounter}) => {
    seen.push(name);
    subreqCounter.count += name.endsWith('1') ? 42 : 4;
    return data(0);
  };
  const keys = ['dekanat_creds:1','dekanat_creds:2'];
  const actions = [];
  for (const attempts of [1,2]) {
    await api.worker.queue({messages:[{body:{keys},attempts,
      retry: o => actions.push(o.delaySeconds), ack: () => actions.push('ack')}]},env,{});
  }
  assert.deepEqual(actions,[120,'ack']);
  assert.deepEqual(seen,[keys[0],keys[1],keys[0]]);
});

test('Telegram 429 plus successful Web Push retries only Telegram', async () => {
  const api = runtime();
  const {env, db, data} = fixture();
  db.set('push_sub:42', '{}');
  let tg = 0, pushes = 0;
  api.fetch = async () => {
    tg++;
    return Response.json(tg === 1 ? {ok:false,error_code:429} : {ok:true}, {status:tg === 1 ? 429 : 200});
  };
  api.sendWebPushNotification = async () => { pushes++; return {ok:true}; };
  const sync = cached => api.syncGradeNotifications(env,'42',cached,data(1),{count:0});
  const read = () => JSON.parse(db.get('dekanat_cache:42'));
  assert.equal((await sync({data:data(0)})).pendingCount,1);
  assert.equal((await sync(read())).pendingCount,0);
  await sync(read());
  assert.equal(tg,2);
  assert.equal(pushes,1);
});

test('empty journal produces no recurring KV writes', async () => {
  const api = runtime();
  const {env, data} = fixture();
  let writes = 0;
  env.PREFS_KV.put = async () => { writes++; };
  await api.syncGradeNotifications(env,'42',{data:data(0)},data(0),{count:12});
  assert.equal(writes,0);
});

test('manual refresh bypasses a warm cache and queues a retry before the next scheduled round', async () => {
  const api = runtime();
  api.Response = Response;
  const {env, db, data} = fixture();
  const term = api.studyTerm();
  const snapshot = n => ({...data(n), absencesVersion:2, studyPlan:{
    ...term, checkedAt:Date.now(), subjects:[{subject:'math'}]
  }});
  db.set('dekanat_cache:42', JSON.stringify({ts:Date.now(), data:snapshot(0)}));
  api.verifyUserAccess = async () => true;
  api.signDekanatToken = async () => 'mock';
  api.decryptDekanatCreds = async () => ({wasEncrypted:true,creds:{user_name:'test',user_pwd:'test'}});
  const jobs = [];
  env.GRADE_CHECKS = { send: async (body,options) => jobs.push({body,options}) };
  let fetches = 0, sends = 0;
  api.fetchDekanatGrades = async () => { fetches++; return snapshot(1); };
  api.notifyTelegramNewGrade = async () => ({delivered: ++sends > 1, subrequestsUsed:1});
  const refresh = async forceRefresh => {
    const url = new URL('https://example.org/dekanat/grades');
    const request = new Request(url, {method:'POST',body:JSON.stringify({userId:'42',forceRefresh})});
    return (await api.handleDekanatRoutes(request,env,{},url)).json();
  };
  assert.equal((await refresh(false)).cached,true);
  assert.equal(fetches,0);
  const result = await refresh(true);
  assert.equal(result.cached,false);
  assert.equal(result.data.subjects[0].grades.length,1);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].options.delaySeconds,120);
  await api.worker.queue({messages:[{body:jobs[0].body,attempts:1,ack(){},retry(){assert.fail();}}]},env,{});
  await refresh(true);
  assert.equal(sends,2);
  assert.equal(fetches,3);
  assert.equal(JSON.parse(db.get('dekanat_cache:42')).pending.length,0);
});

test('manual clicks during a cache read make one forced request and do not impose a cooldown', async () => {
  const html = fs.readFileSync(__dirname + '/index.html','utf8');
  const calls = [];
  const refresh = vm.runInNewContext(html.slice(html.indexOf('let activeGradesRefresh ='),
    html.indexOf('async function loadGrades(forceRefresh)')) + 'refreshGrades',
    {loadGrades: async force => { calls.push(force); }});
  await Promise.all([refresh(false),refresh(true),refresh(true)]);
  assert.deepEqual(calls,[false,true]);
  await refresh(true);
  assert.deepEqual(calls,[false,true,true]);
});

test('server uses latest complete check for freshness, falls back during maintenance or partial data',async()=>{
  const api=runtime();
  api.Response=Response;
  const {env,db,data}=fixture();
  const snapshot={...data(2),absencesVersion:2,studyPlan:{...api.studyTerm(),checkedAt:Date.now(),subjects:[{subject:'math'}]}};
  db.set('dekanat_cache:42',JSON.stringify({ts:Date.now()-86400000,data:snapshot}));
  api.verifyUserAccess=async()=>true;
  api.signDekanatToken=async()=>'mock';
  api.decryptDekanatCreds=async()=>({wasEncrypted:true,creds:{user_name:'test',user_pwd:'test'}});
  env.PORTAL_MONITOR='enabled';
  const status={state:'up',checked:Date.now()-10000};
  env.SYSTEM_DB={prepare:()=>({bind:()=>({first:async()=>status})})};
  let fetches=0;
  api.fetchDekanatGrades=async()=>{fetches++;return {...snapshot,...data(1),partialFetch:true}};
  const refresh=async forceRefresh=>{
    const url=new URL('https://example.org/dekanat/grades');
    const req=new Request(url,{method:'POST',body:JSON.stringify({userId:'42',forceRefresh})});
    return (await api.handleDekanatRoutes(req,env,{},url)).json();
  };
  assert.equal((await refresh(false)).lastSync,status.checked);
  status.state='down';
  assert.equal((await refresh(true)).offline,true);
  assert.equal(fetches,0);
  status.state='up';
  const partial=await refresh(true);
  assert.equal(fetches,1);
  assert.equal(partial.offline,true);
  assert.equal(partial.data.subjects[0].grades.length,2);
});

test('unchanged complete D1 journal avoids a history query and recurring writes',async()=>{
  const api=runtime(),{env,data}=fixture();
  env.PREFS_KV={isStudentKey:()=>true,get:async()=>assert.fail(),put:async()=>assert.fail()};
  const result=await api.syncGradeNotifications(env,42,{data:data(2)},data(2),{count:0});
  assert.equal(result.added,0);
});
