const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const {capacity,plan,pick,deliver}=require('./adaptive.mjs');
const minute=60000;
const start=Date.parse('2026-12-19T08:00:00+02:00');
function fixture(t) {
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec(fs.readFileSync('system.sql','utf8'));
  sql.exec(fs.readFileSync('adaptive.sql','utf8'));
  const db={prepare(q){
    const stmt=sql.prepare(q);
    return {bind:(...args)=>({
      first:async()=>stmt.get(...args),
      all:async()=>({results:stmt.all(...args)}),
      run:async()=>stmt.run(...args)
    })};
  }};
  return {sql,db};
}

for(const n of [71,78,100,200]) test('adaptive full Kyiv day, '+n+' active students',async t=>{
  const {sql,db}=fixture(t);
  const keys=Array.from({length:n+1},(_,i)=>'dekanat_creds:'+i);
  sql.prepare('INSERT INTO dekanat_auth_state(uid,last_round,paused_at) VALUES(?,?,?)').run(String(n),1,1);
  const mark=sql.prepare('INSERT OR REPLACE INTO grade_success(cache_key,checked) VALUES(?,?)');
  const meter=sql.prepare('INSERT INTO usage_hour(hour,queued,consumed) VALUES(?,?,?) ON CONFLICT(hour) DO UPDATE SET queued=queued+excluded.queued,consumed=consumed+excluded.consumed');
  const times=keys.map(()=>[]);
  let jobs=0;
  for(let m=-360;m<1080;m++){
    const now=start+m*minute;
    const h=Math.floor((m+480)/60)%24, min=(m+480)%60;
    const night=h>=1 && h<8;
    const offset=((h-1)*60+min)%210;
    if(night && (offset>=200||offset%10))continue;
    const selected=await plan(db,keys,now,{hour:h,minute:min},night?offset/10:min%20,false);
    assert.ok(selected.length<=10);
    const batch=Math.ceil(selected.length/2);
    meter.run(Math.floor(now/3600000),batch,batch);
    jobs+=batch;
    for(const key of selected){
      const i=Number(key.split(':')[1]);
      if(!night) times[i].push(m);
      mark.run('dekanat_cache:'+i,now);
    }
  }
  assert.equal(times.pop().length,0);
  const gaps=times.flatMap(a=>a.slice(1).map((v,i)=>v-a[i]));
  t.diagnostic(JSON.stringify({ops:jobs*3,min:Math.min(...gaps),max:Math.max(...gaps),rounds:Math.min(...times.map(t=>t.length))}));
  assert.ok(jobs*3<=9000);
  assert.ok(Math.min(...gaps)>=20);
  assert.ok(Math.max(...gaps)<=(n<=100?20:42));
  assert.ok(times.every(a=>a.length>=(n<=100?51:25)));
});

test('overdue checks outrank fresh ones but cannot loop; quotas and backoff limit dispatch',()=>{
  const rows=[{uid:1,dispatched:0,checked:start-minute},{uid:2,dispatched:start-41*minute,checked:start-50*minute},
    {uid:3,dispatched:start-minute,checked:0}];
  assert.equal(pick(rows,start,1)[0].uid,2);
  const usage={queued:0,consumed:0,reads:0,writes:0,lists:0,http:0,cron:0};
  const total=(u,slow=false)=>Array.from({length:20},(_,minute)=>capacity(78,u,{hour:10,minute},slow)).reduce((a,b)=>a+b);
  assert.equal(total(usage),39);
  assert.equal(total(usage,true),20);
  assert.equal(total({...usage,writes:820}),20);
  assert.equal(total({...usage,reads:95000}),0);
  assert.equal(total({...usage,queued:3000}),0);
});

test('one concurrent sender, persisted delivery, independent users, retries and expired leases',async t=>{
  const {db}=fixture(t);
  let sends=0;
  const send=async()=>({delivered:++sends>0});
  await Promise.all([deliver(db,1,'a',send,start),deliver(db,1,'a',send,start)]);
  assert.equal(sends,1);
  assert.ok((await deliver(db,1,'a',send,start+180000)).alreadySent);
  await deliver(db,2,'a',send,start);
  await deliver(db,1,'b',async()=>({delivered:false}),start);
  await deliver(db,1,'b',send,start+120000);
  await assert.rejects(deliver(db,1,'c',async()=>{throw Error('network')},start));
  await deliver(db,1,'c',send,start+120000);
  assert.equal(sends,4);
});

test('a completed push survives a Telegram retry even if the cached pending item was lost',async t=>{
  const {db}=fixture(t);
  await deliver(db,1,'a',async skip=>{assert.equal(skip,false);return {pushDelivered:true}},start);
  await deliver(db,1,'a',async skip=>{assert.equal(skip,true);return {delivered:true}},start+120000);
});

test('priority follows missing success, not a recent failed dispatch',()=>{
  const rows=[{uid:1,dispatched:start-24*minute,checked:start-23*minute},
    {uid:2,dispatched:start-20*minute,checked:start-43*minute}];
  assert.equal(pick(rows,start,1)[0].uid,2);
});

test('adaptive recovery includes each eligible student exactly once',async t=>{
  const {sql,db}=fixture(t);
  const keys=Array.from({length:78},(_,i)=>'dekanat_creds:'+i);
  const checked=[];
  for(let i=0;i<20;i++) checked.push(...await plan(db,keys,start+i*minute,{hour:9,minute:i},i,true));
  assert.deepEqual(checked.sort(),keys.sort());
});
