const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const {studentStore}=require('./student-state.mjs');
const {signSessionToken}=require('./auth.mjs');
const {recordFailures}=require('./system.mjs');
const {getUserKnownGradeKeys,saveUserKnownGradeKeys}=require('./grade-history.mjs');
const worker=require('./worker.js').default;

function fixture(){
  const sql=new DatabaseSync(':memory:');
  sql.exec(fs.readFileSync('system.sql','utf8'));
  sql.exec(fs.readFileSync('student-storage.sql','utf8'));
  const db={prepare(text){
    const stmt=sql.prepare(text);
    return {bind(...args){return {
      async run(){return {meta:stmt.run(...args)}},
      async all(){return {results:stmt.all(...args)}},
      async first(){return stmt.get(...args)??null}
    }},async first(){return stmt.get()??null}};
  }};
  const original=new Map();
  const kv={get:async k=>original.get(k)??null,put:async(k,v)=>original.set(k,v),
    delete:async k=>original.delete(k),list:async()=>({keys:[]})};
  const env={STUDENT_STORAGE:'d1',SYSTEM_DB:db,PREFS_KV:kv,BOT_TOKEN:'fixture'};
  const activate=()=>sql.exec('UPDATE student_store_config SET ready=1');
  return {db,sql,env,kv,original,activate,store:()=>studentStore(db,kv)};
}

test('D1 reads migrated envelopes including pending deliveries and preserves KV originals',async()=>{
  const f=fixture(),key='dekanat_cache:12';
  const value=JSON.stringify({ts:123,data:{subjects:[]},pending:[{gradeKey:'math'}]});
  f.original.set(key,value);
  assert.equal(await f.store().get(key),value);
  f.sql.prepare('INSERT INTO student_state(state_key,payload,modified_ms) VALUES(?,?,0)').run(key,value);
  f.activate();
  const store=f.store();
  assert.equal(await store.get(key),value);
  await store.put(key,JSON.stringify({ts:456,pending:[]}));
  assert.equal(JSON.parse(await f.store().get(key)).ts,456);
  assert.equal(f.original.get(key),value);
  await store.delete(key);
  assert.equal(await f.store().get(key),null);
  assert.equal(f.original.get(key),value);
  await store.put('dekanat_creds:12','fixture');
  assert.equal(f.original.get('dekanat_creds:12'),'fixture');
});

test('outdated writes cannot overwrite a newer refresh or restore a removed account',async()=>{
  const f=fixture(),key='dekanat_cache:42';
  f.activate();
  const a=f.store(),b=f.store();
  await Promise.all([a.get(key),b.get(key)]);
  await b.put(key,'fresh');
  await assert.rejects(a.put(key,'stale'),/D1_CONFLICT/);
  assert.equal(await a.get(key),'fresh');
  await b.delete(key);
  await assert.rejects(a.put(key,'late'),/D1_CONFLICT/);
  assert.equal(await a.get(key),null);
});

test('settings expiration and historical grade keys use D1 without touching credentials or old copies',async()=>{
  const f=fixture(),key='user_sync:10';
  f.activate();
  f.original.set(key,'obsolete');
  await f.store().put(key,'expired',{expiration:1});
  assert.equal(await f.store().get(key),null);
  await saveUserKnownGradeKeys(f.store(),10,new Set(['demo']));
  assert.deepEqual([...await getUserKnownGradeKeys(f.store(),10)],['demo']);
  const exp=f.sql.prepare("SELECT expires_at FROM student_state WHERE state_key='dekanat_known_grades:10'").get();
  assert.ok(Math.abs(exp.expires_at-Date.now()/1000-180*86400)<2);
  assert.equal(f.original.size,1);
});

test('settings sync uses authenticated D1 storage, avoids identical writes and reports storage errors',async()=>{
  const f=fixture();
  f.activate();
  const token=await signSessionToken('42','fixture',f.env);
  const call=(uid,body)=>worker.fetch(new Request('https://example.invalid/user-sync?uid='+uid,{
    headers:{Authorization:'Bearer '+token},method:body?'POST':'GET',body:body&&JSON.stringify({uid,data:body})
  }),f.env,{});
  assert.equal((await call('99')).status,401);
  assert.equal((await call('42',{theme:'dark'})).status,200);
  assert.equal((await (await call('42')).json()).data.theme,'dark');
  assert.equal((await (await call('42',{theme:'dark'})).json()).unchanged,true);
  assert.equal(f.original.size,0);
  f.sql.exec('DROP TABLE student_state');
  assert.equal((await call('42',{theme:'light'})).status,503);
  assert.equal((await call('42')).status,503);
});

test('diagnostics count attempts without storing identifiers or upstream error messages',async()=>{
  const f=fixture();
  await recordFailures(f.db,[{error:'REDIRECT_HTTP_502'},{error:'REDIRECT_HTTP_502'},{error:'secret sample'}],1);
  await recordFailures(f.db,[{error:'AUTH_INVALID_CREDENTIALS'}],2);
  const rows=f.sql.prepare('SELECT reason,attempt,hits FROM grade_failures ORDER BY reason').all();
  assert.deepEqual(rows.map(r=>[r.reason,r.attempt,r.hits]),[['AUTH_INVALID_CREDENTIALS',2,1],['OTHER',1,1],['REDIRECT_HTTP_502',1,2]]);
});

test('real queue module uses D1 snapshots, credentials stay in KV, retry leaves complete grades intact',async t=>{
  const f=fixture();
  f.activate();
  const previous=global.fetch;
  t.after(()=>{global.fetch=previous});
  const {year,month,day}=require('./schedule.mjs').getKyivDateParts();
  const semester=month>=9||month===1||(month===2&&day<8)?1:2;
  const studyPlan={year:month>=9?year:year-1,semester,version:3,checkedAt:Date.now(),subjects:[{subject:'Mathematics'}]};
  const key='dekanat_creds:15',cache='dekanat_cache:15';
  f.original.set(key,await require('./auth.mjs').encryptDekanatCreds({user_name:'sample',user_pwd:'fixture'},f.env));
  await f.store().put(cache,JSON.stringify({ts:123,data:{studyPlan,subjects:[{subject:'Mathematics',grades:[]}]}}));
  const actions=[];
  const consume=attempts=>worker.queue({messages:[{body:{keys:[key]},attempts,ack(){actions.push('ok')},retry(){actions.push('retry')}}]},f.env,{});
  global.fetch=async url=>new Response('',{status:503});
  await consume(1);
  assert.equal(f.sql.prepare('SELECT reason FROM grade_failures').get().reason,'INIT_HTTP_503');
  assert.equal(JSON.parse(await f.store().get(cache)).ts,123);
  global.fetch=async url=>{
    const n=new URL(url).searchParams.get('n');
    if(n==='7') return new Response('<select name="prt"><option value="1" selected>Mathematics</option></select><table id="mMarks"></table>');
    return new Response('<html>demo</html>');
  };
  await consume(2);
  assert.deepEqual(actions,['retry','ok']);
  assert.equal(f.sql.prepare('SELECT sum(checks) AS n FROM usage_hour').get().n,1);
  assert.equal(f.original.size,1);
  assert.ok(f.original.has(key));
});

test('unacknowledged notifications survive D1 reload and clear only after delivery',async()=>{
  const f=fixture();
  f.activate();
  const vm=require('node:vm');
  function sandbox(){
    const ctx={...require('./grades-parser.mjs'),system:require('./system.mjs'),console,TextDecoder,TextEncoder,URL,crypto};
    vm.runInNewContext(require('./worker-fixture.cjs').replace('export default {','globalThis.worker={'),ctx);
    return ctx;
  }
  const data=grades=>({subjects:[{subject:'Math',grades}]});
  const next=data([{value:5,category:'test',date:''}]);
  const first=sandbox();
  first.notifyTelegramNewGrade=async()=>({delivered:false});
  const stateKey='dekanat_cache:14';
  const start=await first.syncGradeNotifications({PREFS_KV:f.store()},'14',{data:data([])},next,{count:0});
  assert.equal(start.pendingCount,1);
  const second=sandbox();
  let count=0;
  second.notifyTelegramNewGrade=async()=>{count++;return {delivered:true}};
  for(let n=0;n<2;n++){
    const kv=f.store();
    const cached=JSON.parse(await kv.get(stateKey));
    await second.syncGradeNotifications({PREFS_KV:kv},'14',cached,next,{count:0});
  }
  assert.equal(count,1);
  assert.equal(JSON.parse(await f.store().get(stateKey)).pending.length,0);
  assert.equal(f.original.size,0);
});

test('a rejected login and an unavailable plan are separate outcomes even with an empty cache', async t=>{
  const f=fixture();
  f.activate();
  const previous=global.fetch;
  t.after(()=>{global.fetch=previous});
  const key='dekanat_creds:16';
  f.original.set(key,await require('./auth.mjs').encryptDekanatCreds({user_name:'fixture',user_pwd:'fixture'},f.env));
  const actions=[];
  const consume=()=>worker.queue({messages:[{body:{keys:[key]},attempts:1,ack(){actions.push('ack')},retry(){actions.push('retry')}}]},f.env,{});
  let calls=0;
  global.fetch=async()=>{calls++;return new Response('demo')};
  await consume();
  assert.equal(calls,3);
  const decoder=new TextDecoder('windows-1251');
  const chars=Array.from({length:256},(_,i)=>decoder.decode(Uint8Array.of(i)));
  const rejected=Uint8Array.from([...'Ви невірно вказали Прізвище або № залікової книжки'],c=>chars.indexOf(c));
  global.fetch=async (_,opt)=>new Response(opt.method==='POST'?rejected:'demo');
  await consume();
  assert.deepEqual(actions,['retry','ack']);
  assert.deepEqual(f.sql.prepare('SELECT reason FROM grade_failures ORDER BY reason').all().map(r=>r.reason),
    ['AUTH_INVALID_CREDENTIALS','PLAN_NO_SESSION']);
  assert.equal(await f.store().get('dekanat_cache:16'),null);
});

test('HTTP 200 maintenance page stops before credentials are sent and preserves D1 grades',async t=>{
  const f=fixture();
  f.activate();
  const prev=global.fetch;
  t.after(()=>{global.fetch=prev});
  const key='dekanat_creds:17',cache='dekanat_cache:17';
  f.original.set(key,await require('./auth.mjs').encryptDekanatCreds({user_name:'test',user_pwd:'demo'},f.env));
  const original=JSON.stringify({data:{subjects:[]},pending:[{gradeKey:'example'}]});
  await f.store().put(cache,original);
  const decoder=new TextDecoder('windows-1251');
  const chars=Array.from({length:256},(_,i)=>decoder.decode(Uint8Array.of(i)));
  const html=Uint8Array.from([...'Технічне обслуговування. Тривають технічні роботи.'],c=>chars.indexOf(c));
  const calls=[],actions=[];
  global.fetch=async(url,options)=>{calls.push(options.method||'GET');return new Response(html)};
  await worker.queue({messages:[{body:{keys:[key]},attempts:1,ack(){actions.push('ack')},retry(delay){actions.push(delay.delaySeconds)}}]},f.env,{});
  assert.deepEqual(calls,['GET']);
  assert.deepEqual(actions,[120]);
  assert.equal(f.sql.prepare('SELECT reason FROM grade_failures').get().reason,'DEKANAT_MAINTENANCE');
  assert.equal(await f.store().get(cache),original);
});

const reconnect=require('./reconnect.mjs');

test('three distinct scheduled rejections pause only the owner and only one Telegram message is claimed',async t=>{
  const f=fixture();
  f.activate();
  f.env.RECONNECT_GUARD='enabled';
  const original=global.fetch;
  t.after(()=>{global.fetch=original});
  const decoder=new TextDecoder('windows-1251');
  const chars=Array.from({length:256},(_,i)=>decoder.decode(Uint8Array.of(i)));
  const rejected=Uint8Array.from([...'Ви невірно вказали Прізвище або № залікової книжки'],c=>chars.indexOf(c));
  const key='dekanat_creds:27';
  f.original.set(key,await require('./auth.mjs').encryptDekanatCreds({user_name:'test',user_pwd:'fixture'},f.env));
  const sent=[];
  let posts=0,unavailable=false;
  global.fetch=async (url,options)=>{
    if(url.startsWith('https://api.telegram.org/')){
      sent.push(JSON.parse(options.body));
      return Response.json({ok:true});
    }
    if(unavailable) return new Response('',{status:503});
    if(options.method==='POST')posts++;
    return new Response(options.method==='POST'?rejected:'demo');
  };
  const consume=(scheduledAt,attempts=1)=>worker.queue({messages:[{
    body:{keys:[key],scheduledAt},attempts,ack(){},retry(){}
  }]},f.env,{});
  await consume(100);
  await consume(100,2);
  await consume(undefined); // early retry from a manual journal refresh
  unavailable=true;
  await consume(200);
  unavailable=false;
  await consume(300);
  assert.equal(await reconnect.paused(f.db,'27'),false);
  await reconnect.deliver(f.env,Date.now());
  assert.equal(sent.length,0);
  await consume(400);
  assert.equal(await reconnect.paused(f.db,'27'),true);
  const before=posts;
  await consume(500);
  assert.equal(posts,before);
  assert.deepEqual(await reconnect.eligible(f.db,[key,'dekanat_creds:28']),['dekanat_creds:28']);
  await Promise.all([reconnect.deliver(f.env,Date.now()),reconnect.deliver(f.env,Date.now())]);
  await reconnect.deliver(f.env,Date.now()+86400000);
  assert.equal(sent.length,1);
  assert.equal(sent[0].chat_id,'27');
  assert.match(sent[0].text,/Мої бали/);
  assert.ok(!sent[0].text.includes('fixture'));
});

test('success clears the streak, re-login cancels stale reminders and rejects out-of-order failures',async()=>{
  const f=fixture();
  for(const r of [1,2]) await reconnect.record(f.db,'55',r,true);
  await reconnect.record(f.db,'55',3,false);
  await reconnect.record(f.db,'55',4,true);
  assert.equal(f.sql.prepare('SELECT failures FROM dekanat_auth_state').get().failures,1);
  for(const r of [5,6])await reconnect.record(f.db,'55',r,true);
  await reconnect.record(f.db,'55',7,false);
  assert.equal(await reconnect.paused(f.db,'55'),true);
  await reconnect.reset(f.db,'55',100);
  await reconnect.record(f.db,'55',99,true);
  assert.equal(await reconnect.paused(f.db,'55'),false);
  const row=f.sql.prepare('SELECT failures,notice FROM dekanat_auth_state').get();
  assert.equal(row.failures,0);
  assert.equal(row.notice,'none');
});

test('only an explicit rate rejection is retried; ambiguous timeout and blocked bot do not repeat',async t=>{
  const f=fixture();
  const original=global.fetch;
  t.after(()=>{global.fetch=original});
  let calls=0;
  global.fetch=async()=>{
    calls++;
    if(calls===1) return Response.json({ok:false,error_code:429,parameters:{retry_after:90}});
    if(calls===2) throw Error('timeout');
    return Response.json({ok:false,error_code:403});
  };
  for(const round of [1,2,3])await reconnect.record(f.db,'31',round,true);
  const now=Date.now();
  await reconnect.deliver(f.env,now);
  await reconnect.deliver(f.env,now+59000);
  assert.equal(calls,1);
  await reconnect.deliver(f.env,now+100000);
  for(const round of [1,2,3])await reconnect.record(f.db,'32',round,true);
  await reconnect.deliver(f.env,now+200000);
  await reconnect.deliver(f.env,now+86400000);
  assert.equal(calls,3);
  assert.ok(await reconnect.paused(f.db,'31'));
  assert.ok(await reconnect.paused(f.db,'32'));
});

test('only a verified and persisted login reactivates checks; manual refresh cannot bypass the pause',async()=>{
  const vm=require('node:vm');
  const f=fixture();
  f.activate();
  f.env.RECONNECT_GUARD='enabled';
  const ctx={...require('./grades-parser.mjs'),system:require('./system.mjs'),console,TextDecoder,TextEncoder,
    URL,Response,Request,crypto,reconnect,atob,btoa};
  vm.runInNewContext(require('./worker-fixture.cjs').replace('export default {','globalThis.worker={'),ctx);
  for (const r of [1,2,3]) await reconnect.record(f.db,'58',r,true);
  const token=await signSessionToken('58','test',f.env);
  const post=(endpoint,id='58')=>ctx.worker.fetch(new Request('https://example.invalid/dekanat/'+endpoint,{
    method:'POST',headers:{Authorization:'Bearer '+token},
    body:JSON.stringify({userId:id,user_name:'name',user_pwd:'test',forceRefresh:true})
  }),f.env,{});
  let logins=0;
  ctx.fetchDekanatGrades=async()=>{logins++;throw Error('AUTH_INVALID_CREDENTIALS')};
  assert.equal((await post('grades')).status,401);
  assert.equal((await post('login-check','59')).status,401);
  assert.equal(logins,0);
  assert.equal((await post('login-check')).status,401);
  assert.equal(await reconnect.paused(f.db,'58'),true);
  ctx.fetchDekanatGrades=async()=>({subjects:[]});
  const put=f.kv.put;
  f.kv.put=async()=>{throw Error('unavailable')};
  assert.equal((await post('login-check')).status,502);
  assert.equal(await reconnect.paused(f.db,'58'),true);
  f.kv.put=put;
  assert.equal((await post('login-check')).status,200);
  assert.equal(await reconnect.paused(f.db,'58'),false);
});
