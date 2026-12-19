const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const vm = require('node:vm');
const system = require('./system.mjs');
const login = require('./login.mjs');
function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(fs.readFileSync('system.sql','utf8'));
  const db = {prepare(text) {
    const statement = sql.prepare(text);
    let params = [];
    return {
      bind(...values) { params=values; return this; },
      async first() { return statement.get(...params); },
      async run() { return {meta:statement.run(...params)}; }
    };
  }};
  const env={SYSTEM_DB:db,ADMIN_USER_ID:'42',BOT_TOKEN:'local-test',
    PREFS_KV:{get:async()=>null,put:async()=>{},list:async()=>({keys:[]})}};
  const call = async (path,body,headers={}) => {
    const worker = (await import('./worker.js')).default;
    return worker.fetch(new Request('https://example.org'+path,{headers,
      ...(body ? {method:'POST',body:JSON.stringify(body)} : {})}),env,{});
  };
  return {db,env,call};
}

test('private routes require authentication before accessing data',async()=>{
  const {call}=fixture();
  for (const path of ['/api/admin/system','/api/admin/journal','/api/admin/journal?userId=13','/dekanat/settings?userId=42','/user-sync?uid=42','/push/list']) {
    assert.ok([401,403].includes((await call(path)).status),path);
  }
  for(const path of ['/dekanat/login-check','/dekanat/grades','/dekanat/logout','/dekanat/settings',
    '/push/subscribe','/push/test','/push/unsubscribe','/user-sync','/sync-bot-groups','/create-stars-invoice',
    '/dekanat/cron-run','/dekanat/test-notify','/broadcast','/api/send_dm','/api/admin','/']) {
    const result=await call(path,{uid:'42',userId:'42',user_name:'example',user_pwd:'mock',data:{}});
    assert.ok([401,403].includes(result.status),path+' '+result.status);
  }
  assert.equal((await call('/avatar/42')).status,404);
});

test('one-time login confirmation is bound to one browser and one owner',async()=>{
  const {db,call}=fixture();
  const {code,proof}=await (await call('/gen-code',{})).json();
  assert.equal(await login.confirm(db,code,{id:13,username:'xmice'}),true);
  assert.equal(await login.confirm(db,code,{id:42}),false);
  assert.equal((await call('/auth-code',{code,proof:'wrong'})).status,404);
  const session=await (await call('/auth-code',{code,proof})).json();
  assert.equal((await call('/auth-code',{code,proof})).status,404);
  const auth={Authorization:'Bearer '+session.sessionToken};
  assert.equal((await call('/api/admin/system',null,auth)).status,403);
  assert.equal((await call('/api/admin/journal',null,auth)).status,403);
  assert.equal((await call('/api/admin/journal?userId=13',null,auth)).status,403);
  assert.equal((await call('/dekanat/settings?userId=13',null,auth)).status,200);
  assert.equal((await call('/dekanat/settings?userId=42',null,auth)).status,401);
  assert.equal((await call('/push/test',{userId:42},auth)).status,401);
  assert.equal((await call('/push/subscribe',{userId:13,subscription:{endpoint:'https://example.org'}},auth)).status,400);
});

test('admin sees aggregate counters only, and errors slow down then recover',async()=>{
  const {db,env,call}=fixture();
  const token=await login.link(db,{id:42});
  const session=await (await call('/auth?token='+token)).json();
  assert.equal((await call('/auth?token='+token)).status,404);
  await system.measured('cron',env,{},async scoped=>{
    await scoped.PREFS_KV.get('test');
    await scoped.PREFS_KV.put('test','mock');
    await scoped.PREFS_KV.list();
  });
  await system.report(db,true);
  await system.report(db,true);
  const r=await call('/api/admin/system',null,{Authorization:'Bearer '+session.sessionToken});
  assert.equal(r.status,200);
  const data=await r.json();
  assert.equal(data.cron,1);
  assert.equal(data.reads,1);
  assert.equal(data.writes,1);
  assert.equal(data.lists,1);
  assert.ok(data.until_ms>Date.now());
  assert.ok(!JSON.stringify(data).includes('mock'));
  await system.report(db,false);
  assert.equal((await system.snapshot(db)).until_ms,0);
});

test('service worker never caches private API responses or admin data',async()=>{
  const handlers={};
  const self={addEventListener:(event,handler)=>{handlers[event]=handler}};
  vm.runInNewContext(fs.readFileSync('sw.js','utf8'),{self,URL});
  for(const path of ['/auth','/user-sync','/api/admin/system','/api/admin/journal','/push/list','/dekanat/settings']) {
    let intercepted=false;
    handlers.fetch({request:new Request('https://example.workers.dev'+path),respondWith:()=>{intercepted=true}});
    assert.equal(intercepted,false);
  }
});

test('all inline scripts compile and required PWA assets exist',()=>{
  const html=fs.readFileSync('index.html','utf8');
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) new vm.Script(m[1]);
  for(const file of ['app.css','firebase-client.js','admin-system.js','admin-journal.js','script.js','manifest.json','icon-192.png']) {
    assert.ok(fs.existsSync(file));
    assert.ok(fs.readFileSync('sw.js','utf8').includes(file));
  }
});

test('directory excludes archived journals, tokens, and other private fields', async()=>{
  const {directory}=await import('./admin-users.mjs');
  const [item]=directory([{name:'users/42',fields:{name:{stringValue:'test'},dekanat:{},password:{},sessionToken:{}}}]);
  assert.deepEqual(Object.keys(item.fields),['name']);
  const {call}=fixture();
  assert.equal((await call('/api/admin/users')).status,403);
  assert.equal((await call('/api/admin/users',{action:'unlink-user',userId:'42'})).status,403);
});

test('webhook registration keeps the current URL and pending messages, once per version',async t=>{
  const {env}=fixture();
  Object.assign(env,{WORKER_URL:'https://mock.example',WEBHOOK_SECRET:'test-only',HOOK_VERSION:'one'});
  const calls=[];
  t.mock.method(globalThis,'fetch',async (_,opts)=>{
    calls.push(JSON.parse(opts.body));
    return Response.json({ok:true,result:{url:'https://mock.example/bot'}});
  });
  await system.maintenance(env,Date.now());
  await system.maintenance(env,Date.now());
  assert.equal(calls.length,2);
  assert.equal(calls[1].drop_pending_updates,false);
  assert.equal(calls[1].url,'https://mock.example/bot');
  assert.equal(calls[1].secret_token,env.WEBHOOK_SECRET);
});

test('slower mode covers the full roster over 40 minutes and returns to 20 minutes',async()=>{
  const {env,db}=fixture();
  const worker=(await import('./worker.js')).default;
  const roster=Array.from({length:78},(_,i)=>'dekanat_creds:'+i);
  env.PREFS_KV.get=async key=>key==='dekanat_creds_index'?JSON.stringify({ts:Date.now(),keys:roster}):null;
  const times=[];
  env.GRADE_CHECKS={sendBatch:async jobs=>times.push(...jobs.flatMap(j=>j.body.keys))};
  const start=Date.parse('2026-12-19T10:00:00Z');
  await db.prepare('UPDATE health SET until_ms=?').bind(start+40*60000).run();
  for(let i=0;i<60;i++) {
    if(i===40){ assert.deepEqual(times.sort(),[...roster].sort()); times.length=0; }
    const saves=[];
    await worker.scheduled({scheduledTime:start+i*60000},env,{waitUntil:p=>saves.push(p)});
    await Promise.all(saves);
  }
  assert.deepEqual(times.sort(),[...roster].sort());
});

test('admin stats renderer uses text nodes and clears counters on lost access',async t=>{
  const {loadSystem}=await import('./admin-system.js');
  const nodes={button:{},'[role=status]':{},dl:{items:[],replaceChildren(){this.items=[]},append(...x){this.items.push(...x)}}};
  global.document={createElement:()=>({})};
  t.after(()=>delete global.document);
  const root={querySelector:key=>nodes[key]};
  const {db}=fixture();
  await loadSystem(root,async()=>Response.json(await system.snapshot(db)));
  assert.equal(nodes.dl.items.length,30);
  assert.ok(nodes.dl.items.some(node=>node.textContent?.startsWith('Firestore')));
  await loadSystem(root,async()=>new Response(null,{status:403}));
  assert.equal(nodes.dl.items.length,0);
  assert.equal(nodes.button.disabled,false);
});

test('installed app serves the shell and CSS offline without storing a login URL', async()=>{
  const handlers={}, items=new Map(), base='https://example.org/sitetg/';
  const key=r=>new URL(r.url || r,base).href;
  const self={location:new URL(base+'sw.js'), addEventListener:(k,v)=>handlers[k]=v,skipWaiting:async()=>{}};
  const cache={
    async addAll(files){for(const name of files) items.set(key(name),new Response(fs.readFileSync(name)));},
    async add(){throw Error('offline')},
    async match(request){return items.get(key(request))?.clone()}
  };
  const caches={open:async()=>cache};
  vm.runInNewContext(fs.readFileSync('sw.js','utf8'), {self,URL,caches,fetch:async()=>{throw Error('offline')}});
  const tasks=[];
  const waitUntil=p=>tasks.push(p);
  handlers.install({waitUntil});
  await Promise.all(tasks);
  const open=async(path,mode)=>{
    let response;
    handlers.fetch({request:{url:base+path,method:'GET',headers:new Headers(),mode},
      respondWith(p){response=p},waitUntil});
    return (await response).text();
  };
  assert.match(await open('','navigate'),/app.css/);
  assert.match(await open('app.css','no-cors'),/system-stats/);
  assert.match(await open('?tg_token=mock','navigate'),/app.css/);
  assert.ok(![...items.keys()].some(url=>url.includes('tg_token')));
});

test('admin journal lists connected users safely and returns cached grades with dates', async () => {
  const { db, env, call } = fixture();
  const { formatExactKyivTime } = await import('./admin-journal.js');
  const token = await login.link(db, { id: 42 });
  const session = await (await call('/auth?token=' + token)).json();
  const auth = { Authorization: 'Bearer ' + session.sessionToken };

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', year: 'numeric', month: 'numeric', day: 'numeric'
  }).formatToParts(new Date());
  const part = type => Number(parts.find(p => p.type === type).value);
  const month = part('month');
  const year = part('year') - (month < 9 ? 1 : 0);
  const semester = month >= 9 || month === 1 || (month === 2 && part('day') < 8) ? 1 : 2;
  const now = Date.now();
  const sampleJournal = {
    studentName: 'Тестовий Студент',
    group: 'ФЕП-21',
    average: '88.5',
    totalAbsences: 1,
    absencesVersion: 2,
    studyPlan: { year, semester, checkedAt: now, subjects: [{ subject: 'Алгоритми' }] },
    subjects: [{
      subject: 'Алгоритми',
      teacher: 'доц. Іваненко',
      total: 88.5,
      absencesCount: 1,
      grades: [
        { category: 'Лаб', date: '10.12', value: 15 },
        { category: 'Лек', date: '12.12', value: 'Н', isAbsence: true }
      ]
    }]
  };

  const kvStore = new Map([
    ['dekanat_creds_index', JSON.stringify({ ts: now, keys: ['dekanat_creds:90013'] })],
    ['dekanat_creds:90013', JSON.stringify({ user_name: 'example', user_pwd: 'mock' })],
    ['dekanat_cache:90013', JSON.stringify({ ts: now, data: sampleJournal })]
  ]);
  env.PREFS_KV = {
    get: async k => kvStore.get(k) || null,
    put: async (k, v) => kvStore.set(k, v),
    list: async () => ({ keys: [{ name: 'dekanat_creds:90013' }], list_complete: true })
  };

  const listRes = await call('/api/admin/journal?refresh=1', null, auth);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.ok, true);
  assert.equal(listJson.users.length, 1);
  assert.equal(listJson.users[0].userId, '90013');
  assert.equal(listJson.users[0].studentName, 'Тестовий Студент');
  assert.equal(listJson.users[0].group, 'ФЕП-21');
  assert.equal(listJson.users[0].average, '88.5');
  assert.equal(listJson.users[0].totalAbsences, 1);
  assert.equal(listJson.users[0].lastSync, now);
  const serializedList = JSON.stringify(listJson);
  assert.ok(!serializedList.includes('user_pwd'));
  assert.ok(!serializedList.includes('"mock"'));
  assert.ok(!serializedList.includes('example'));

  const userRes = await call('/api/admin/journal?userId=90013', null, auth);
  assert.equal(userRes.status, 200);
  const userJson = await userRes.json();
  assert.equal(userJson.ok, true);
  assert.equal(userJson.data.average, '88.5');
  assert.equal(userJson.data.totalAbsences, 1);
  assert.equal(userJson.data.subjects[0].grades[0].value, 15);
  assert.equal(userJson.data.subjects[0].grades[0].date, '10.12');
  assert.equal(userJson.lastSync, now);

  assert.equal((await call('/api/admin/journal?userId=abc', null, auth)).status, 400);
  assert.equal((await call('/api/admin/journal?userId=999999', null, auth)).status, 404);
  assert.equal(formatExactKyivTime(0), '');
  assert.match(formatExactKyivTime(Date.parse('2026-12-19T00:30:00Z')), /^19\.12 02:30$/);
});

test('signed dekanatToken keeps Dekanat routes accessible without expanding access', async () => {
  const { db, env, call } = fixture();
  const token = await login.link(db, { id: 13, username: 'student' });
  const session = await (await call('/auth?token=' + token)).json();
  const auth = { Authorization: 'Bearer ' + session.sessionToken };

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', year: 'numeric', month: 'numeric', day: 'numeric'
  }).formatToParts(new Date());
  const part = type => Number(parts.find(p => p.type === type).value);
  const month = part('month');
  const year = part('year') - (month < 9 ? 1 : 0);
  const semester = month >= 9 || month === 1 || (month === 2 && part('day') < 8) ? 1 : 2;
  const now = Date.now();
  const sampleJournal = {
    studentName: 'Студент',
    group: 'ФЕП-21',
    average: '90',
    totalAbsences: 0,
    absencesVersion: 2,
    studyPlan: { year, semester, checkedAt: now, subjects: [{ subject: 'Алгоритми' }] },
    subjects: [{ subject: 'Алгоритми', total: 90, absencesCount: 0, grades: [] }]
  };
  const kvStore = new Map([
    ['dekanat_creds:13', JSON.stringify({ user_name: 'student_13', user_pwd: 'mock' })],
    ['dekanat_cache:13', JSON.stringify({ ts: now, data: sampleJournal })]
  ]);
  env.PREFS_KV = {
    get: async k => kvStore.get(k) || null,
    put: async (k, v) => kvStore.set(k, v),
    delete: async k => kvStore.delete(k),
    list: async () => ({ keys: [], list_complete: true })
  };

  // Obtain a real server-signed dekanatToken using user 13's sessionToken.
  const firstRes = await call('/dekanat/grades', { userId: '13', user_name: 'student_13' }, auth);
  assert.equal(firstRes.status, 200);
  const firstJson = await firstRes.json();
  const { dekanatToken } = firstJson;
  assert.ok(dekanatToken);
  assert.equal(firstJson.userName, 'student_13');

  // Auto-restore with ONLY userId + valid sessionToken returns userName + dekanatToken + cached grades.
  const restoreRes = await call('/dekanat/grades', { userId: '13' }, auth);
  assert.equal(restoreRes.status, 200);
  const restoreJson = await restoreRes.json();
  assert.equal(restoreJson.ok, true);
  assert.equal(restoreJson.userName, 'student_13');
  assert.ok(restoreJson.dekanatToken);

  // Without sessionToken, valid dekanatToken still works for user 13's Dekanat routes.
  const gradesNoSession = await call('/dekanat/grades', { userId: '13', user_name: 'student_13', dekanatToken });
  assert.equal(gradesNoSession.status, 200);
  assert.equal((await gradesNoSession.json()).ok, true);

  const settingsNoSession = await call('/dekanat/settings', { userId: '13', notifsEnabled: false, dekanatToken });
  assert.equal(settingsNoSession.status, 200);

  // Same token MUST NOT grant access to another user or non-Dekanat/admin routes.
  assert.equal((await call('/dekanat/grades', { userId: '42', user_name: 'other', dekanatToken })).status, 401);
  assert.equal((await call('/dekanat/settings', { userId: '42', notifsEnabled: true, dekanatToken })).status, 403);
  assert.equal((await call('/dekanat/logout', { userId: '42', dekanatToken })).status, 403);
  assert.equal((await call('/user-sync', { uid: '13', dekanatToken, data: {} })).status, 401);
  assert.equal((await call('/api/admin/system', null, { Authorization: 'Bearer ' + dekanatToken })).status, 403);
  assert.equal((await call('/api/admin/journal', null, { Authorization: 'Bearer ' + dekanatToken })).status, 403);

  // Forged token is rejected.
  assert.equal((await call('/dekanat/grades', { userId: '13', user_name: 'student_13', dekanatToken: 'dk1.13.fake.9999999999.bad' })).status, 401);
});
