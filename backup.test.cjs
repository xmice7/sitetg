const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {verify,snapshotD1}=require('./ops/backup.cjs');
const {report}=require('./ops/usage.cjs');

test('a D1 snapshot round-trips schema, Unicode, NULL, indices and triggers in isolated SQLite',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(fs.readFileSync('system.sql','utf8'));
  db.exec("UPDATE portal_health SET state='down' WHERE id=1");
  db.prepare('INSERT INTO student_state VALUES(?,?,NULL,?,?)')
    .run('demo',JSON.stringify({name:'Тест',pending:['x']}),1234567890000,1);
  const api=async (_,body)=>!body?{result:[{name:'sitetg-system',uuid:'test'}]}:
    {result:[{results:db.prepare(body.sql).all()}]};
  const data=await snapshotD1({api,account:'test'});
  assert.ok(data.rows.find(r=>r.tbl==='student_state'));
  assert.equal(verify({...data,kind:'d1',version:1}),data.rows.length);
  data.rows.push(data.rows.find(r=>r.tbl==='student_state'));
  assert.throws(()=>verify({...data,kind:'d1',version:1}));
});

test('Firestore document paths and typed fields survive isolated restoration',()=>{
  const doc={name:'projects/telegram-xmice/databases/(default)/documents/test/1/nested/2',
    fields:{list:{arrayValue:{values:[{integerValue:'123'},{stringValue:'тест'}]}}}};
  const data={kind:'firestore',version:1,docs:[doc]};
  assert.equal(verify(data),1);
  assert.throws(()=>verify({...data,docs:[doc,doc]}));
});

test('first 24 hour report is created once and only after the full window',async t=>{
  const folder=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'sitetg-usage-'));
  const first=path.join(folder,'first-24h.json');
  t.after(()=>{for (const name of [first,path.join(folder,'usage.json')]) if(fs.existsSync(name)) fs.unlinkSync(name);fs.rmdirSync(folder)});
  const api=async()=>({data:{viewer:{accounts:[{workersInvocationsAdaptive:[],kvOperationsAdaptiveGroups:[],
    queueMessageOperationsAdaptiveGroups:[],d1AnalyticsAdaptiveGroups:[]}]}}});
  const run=now=>report({api,account:'test'},folder,Date.parse(now));
  await run('2026-12-19T14:00Z');
  assert.equal(fs.existsSync(first),false);
  await run('2026-12-20T04:00Z');
  const saved=JSON.parse(fs.readFileSync(first));
  assert.equal(Date.parse(saved.to)-Date.parse(saved.from),86400000);
  await run('2026-12-21T04:00Z');
  assert.deepEqual(JSON.parse(fs.readFileSync(first)),saved);
});

test('recovery uses an official external form without submitting the journal password',()=>{
  const page=fs.readFileSync('index.html','utf8');
  const text=page.match(/<details class="grades-recovery">[\s\S]*?<\/details>/)[0];
  assert.match(text,/https:\/\/forms\.office\.com\/pages\/responsepage\.aspx/);
  assert.match(text,/tel:\+380322394842/);
  assert.doesNotMatch(text,/<input|<form|onclick=/);
});

test('scheduled archive audit checks older files and flags corruption or missing backups',t=>{
  const {auditArchives}=require('./ops/backup.cjs');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'sitetg-audit-'));
  const files=['firestore-100.dpapi','firestore-200.dpapi'];
  t.after(()=>{for (const f of files) fs.unlinkSync(path.join(dir,f));fs.rmdirSync(dir)});
  const doc={name:'projects/telegram-xmice/databases/(default)/documents/demo/1'};
  for(const [i,f] of files.entries()) fs.writeFileSync(path.join(dir,f),JSON.stringify({kind:'firestore',version:1,created:(i+1)*100,docs:[doc]}));
  const audit=()=>auditArchives(dir,0,b=>b);
  assert.ok(audit().firestore.ok);
  assert.equal(audit().d1.ok,false);
  fs.writeFileSync(path.join(dir,files[0]),'damaged');
  const result=audit().firestore;
  assert.equal(result.ok,false);
  assert.equal(result.results[1].error,'RESTORE_FAILED');
  assert.equal(result.results[0].count,1);
});
