const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const portal=require('./availability.mjs');
const worker=require('./worker.js').default;
const start=Date.parse('2026-12-19T02:00:00Z');

function fixture(t) {
  const sql=new DatabaseSync(':memory:');
  sql.exec(fs.readFileSync('system.sql','utf8'));
  sql.exec(fs.readFileSync('availability.sql','utf8'));
  const db={prepare(query){
    const stmt=sql.prepare(query);
    const bind=(...args)=>({
      async run(){return {meta:stmt.run(...args)}},
      async first(){return stmt.get(...args)??null},
      async all(){return {results:stmt.all(...args)}}
    });
    return {bind,...bind()};
  }};
  const env={SYSTEM_DB:db,PORTAL_MONITOR:'enabled',ADMIN_USER_ID:'99',BOT_TOKEN:'test'};
  const before=global.fetch;
  t.after(()=>{global.fetch=before;sql.close()});
  const mock={state:'up',alerts:[],probes:0,failed:false};
  const decoder=new TextDecoder('windows-1251');
  const table=Array.from({length:256},(_,i)=>decoder.decode(Uint8Array.of(i)));
  const maintenance=Uint8Array.from([...'Тривають технічні роботи'],c=>table.indexOf(c));
  global.fetch=async (url,options)=>{
    if (url.startsWith('https://api.telegram.org/')) {
      mock.alerts.push(JSON.parse(options.body));
      return Response.json({ok:!mock.failed});
    }
    mock.probes++;
    assert.ok(!options.body);
    if (mock.state==='network') throw Error('test');
    return new Response(mock.state==='down'?maintenance:'<input name="user_name"><input name="user_pwd">');
  };
  return {sql,env,mock,db};
}

test('pause, one admin alert per transition, 5 minute probes, night recovery for all 78',async t=>{
  const {env,mock,db}=fixture(t);
  const roster=Array.from({length:78},(_,i)=>'dekanat_creds:'+i);
  const jobs=[];
  env.PREFS_KV={get:async()=>JSON.stringify({keys:roster,ts:Date.now()}),put:async()=>{}};
  env.GRADE_CHECKS={sendBatch:async b=>jobs.push(...b)};
  const previous=Date.now;
  t.after(()=>{Date.now=previous});
  const minute=async n=>{
    Date.now=()=>start+n*60000;
    await worker.scheduled({scheduledTime:Date.now()},env,{waitUntil(){}});
  };
  mock.state='down';
  for(let i=0;i<10;i++) await minute(i);
  assert.equal(mock.probes,2);
  assert.equal(jobs.length,0);
  assert.equal(mock.alerts.length,1);
  assert.ok(await portal.paused(db));
  let ack=false;
  await worker.queue({messages:[{body:{keys:roster.slice(0,2)},ack(){ack=true}}]},env,{});
  assert.equal(ack,true);
  mock.state='up';
  for(let i=10;i<30;i++) await minute(i);
  assert.equal(mock.alerts.length,2);
  assert.ok(mock.alerts.every(m=>m.chat_id==='99'));
  assert.match(mock.alerts[1].text,/знову доступний/);
  assert.equal(jobs.length,40);
  assert.deepEqual(jobs.flatMap(j=>j.body.keys).sort(),roster.sort());
  assert.equal((await portal.dashboard(db,roster,Date.now())).remaining,0);
});

test('short outage is ignored, repeated outage confirmed, failed alert is retried once',async t=>{
  const {env,mock,db}=fixture(t);
  const tick=n=>portal.tick(env,start+n*60000,async()=>{});
  await tick(0);
  mock.state='network';
  await tick(5);
  assert.equal(await portal.paused(db),false);
  mock.state='up';
  await tick(6);
  assert.equal(mock.alerts.length,0);
  mock.state='network';
  await tick(11);
  mock.failed=true;
  await tick(12);
  assert.equal(await portal.paused(db),true);
  assert.equal(mock.alerts.length,1);
  mock.failed=false;
  await tick(13);
  await tick(14);
  await tick(15);
  assert.equal(mock.alerts.length,2);
  assert.equal((await portal.dashboard(db,[],Date.now())).pendingAlerts,0);
});

test('dashboard counts only currently connected users and exposes no identifiers',async t=>{
  const {env,db}=fixture(t);
  await portal.trackChecks(env,[{userId:'12345'},{userId:'55555'},{userId:'42',partialFetch:true}],start);
  const result=await portal.dashboard(db,['dekanat_creds:12345','dekanat_creds:42'],start);
  assert.equal(result.total,2);
  assert.equal(result.recent,1);
  assert.ok(!JSON.stringify(result).includes('12345'));
});

test('paused students are removed after scheduling without shifting peers or creating empty jobs',async t=>{
  const {env}=fixture(t);
  env.RECONNECT_GUARD='enabled';
  const reconnect=require('./reconnect.mjs');
  const roster=Array.from({length:78},(_,i)=>'dekanat_creds:'+(100+i));
  env.PREFS_KV={get:async()=>JSON.stringify({keys:roster,ts:Date.now()}),list:async()=>({keys:roster.map(name=>({name}))}),put:async()=>{}};
  const jobs=[];
  env.GRADE_CHECKS={sendBatch:async batch=>jobs.push(...batch)};
  for(const round of [1,2,3]) await reconnect.record(env.SYSTEM_DB,'100',round,true);
  // Force a new isolate's index through a different fixture clock.
  const prev=Date.now;
  t.after(()=>{Date.now=prev});
  const at=Date.parse('2026-12-20T08:00:00+02:00');
  Date.now=()=>at;
  await worker.scheduled({scheduledTime:at},env,{waitUntil(){}});
  assert.deepEqual(jobs.flatMap(j=>j.body.keys),[roster[20],roster[40],roster[60]]);
  assert.ok(jobs.every(j=>j.body.scheduledAt===at));
  await reconnect.reset(env.SYSTEM_DB,'100',at+1);
  jobs.length=0;
  Date.now=()=>at+1200000;
  await worker.scheduled({scheduledTime:Date.now()},env,{waitUntil(){}});
  assert.deepEqual(jobs.flatMap(j=>j.body.keys),[roster[0],roster[20],roster[40],roster[60]]);
});

test('dashboard groups linked accounts, excludes unrelated data and weights complete checks',async t=>{
  const {sql,db,env}=fixture(t);
  sql.exec(`INSERT INTO dekanat_auth_state(uid,last_round,paused_at) VALUES('12345',1,1);
    INSERT INTO student_state(state_key,modified_ms) VALUES('user_sync:999',0),('dekanat_cache:777',0);`);
  const keys=['12345','45678'].map(id=>'dekanat_creds:'+id);
  assert.equal((await portal.dashboard(db,keys,start)).averageMs,null);
  await portal.trackChecks(env,[{userId:'45678',elapsedMs:100},{userId:'777',elapsedMs:200},
    {userId:'45678',error:'network',elapsedMs:42},{userId:'45678',partialFetch:true,elapsedMs:42},
    {userId:'45678',skipped:true,elapsedMs:42}],start);
  await portal.trackChecks(env,[{userId:'45678',elapsedMs:600}],start+100);
  const d=await portal.dashboard(db,keys,start+200);
  assert.deepEqual([d.active,d.paused,d.disconnected,d.samples,d.averageMs],[1,1,1,3,300]);
  assert.ok(!JSON.stringify(d).includes('12345'));
  assert.equal((await portal.dashboard(db,keys,start+86400000)).samples,0);
  assert.equal((await portal.dashboard(db,[...keys,'dekanat_creds:777'],start)).disconnected,0);
});

test('migration covers ongoing outage, ignores repeated probes and persists recovery after notification',async t=>{
  const {sql,db}=fixture(t);
  sql.exec('DROP TRIGGER portal_outage; DROP TRIGGER portal_restored; DROP TABLE portal_incidents; DROP TABLE grade_duration;');
  await portal.observe(db,'maintenance',start);
  sql.exec(fs.readFileSync('monitoring.sql','utf8').repeat(2));
  await portal.observe(db,'maintenance',start+60000);
  assert.equal((await portal.dashboard(db,[],start+60000)).incidents[0].ended,null);
  await portal.observe(db,'ok',start+300000);
  sql.exec('DELETE FROM portal_alert');
  const d=await portal.dashboard(db,[],start+300000);
  assert.deepEqual(d.incidents.map(r=>({...r})),[{started:start,ended:start+300000,reason:'maintenance'}]);
  await portal.observe(db,'maintenance',start+600000);
  assert.equal((await portal.dashboard(db,[],start+600000)).incidents.length,2);
});

test('rolling activity includes current hour and forecast waits after UTC midnight',async t=>{
  const {sql,db}=fixture(t);
  const h=start/3600000;
  sql.exec(`INSERT INTO usage_hour(hour,checks) VALUES(${h-24},1),(${h-23},2),(${h},3)`);
  assert.deepEqual((await portal.dashboard(db,[],start)).activity.map(r=>r.checks),[2,3]);
  const {forecast}=await import('./admin-system.js');
  assert.equal(forecast(10,Date.parse('2026-12-19T00:14:59Z')),null);
  assert.equal(forecast(500,Date.parse('2026-12-19T12:00:00Z')),1000);
  assert.equal(forecast(0,start),0);
});

test('adaptive scheduler suppresses overlapping cron and releases a rejected queue batch',async t=>{
  const {env,db,sql}=fixture(t);
  const at=Date.parse('2026-12-21T09:00:00+02:00');
  const prev=Date.now;
  Date.now=()=>at;
  t.after(()=>{Date.now=prev});
  const keys=Array.from({length:78},(_,i)=>'dekanat_creds:'+(700+i));
  env.ADAPTIVE_CHECKS='enabled';
  env.PREFS_KV={get:async()=>JSON.stringify({keys,ts:at}),put:async()=>{}};
  env.GRADE_CHECKS={sendBatch:async()=>{throw Error('queue rejected')}};
  const run=()=>worker.scheduled({scheduledTime:at},env,{waitUntil(){ }});
  await assert.rejects(run(),/queue rejected/);
  assert.equal(sql.prepare('SELECT count(*) n FROM grade_dispatch').get().n,0);
  const jobs=[];
  env.GRADE_CHECKS.sendBatch=async batch=>jobs.push(...batch);
  await run();
  await run();
  assert.equal(jobs.length,2);
  assert.equal(new Set(jobs.flatMap(j=>j.body.keys)).size,4);
});
