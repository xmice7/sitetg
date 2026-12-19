// Windows only. Run from an isolated copy in LOCALAPPDATA, never the public site.
const fs=require('node:fs');
const cp=require('node:child_process');
const path=require('node:path');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const root=()=>path.join(process.env.LOCALAPPDATA,'sitetg-ops','daily');


function dpapi(buf,operation){
  const code="$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;"+
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());"+
    "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::"+operation+
    "($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))";
  const out=cp.execFileSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',code],{input:buf.toString('base64'),windowsHide:true,
      stdio:['pipe','pipe','pipe'],maxBuffer:128*1024*1024});
  return Buffer.from(out.toString().trim(),'base64');
}
function wrangler(...args){
  const cli=path.join(process.env.APPDATA,'npm','node_modules','wrangler','bin','wrangler.js');
  return JSON.parse(cp.execFileSync(process.execPath,[cli,...args,'--json'],{
    windowsHide:true,timeout:60000,stdio:['ignore','pipe','pipe'],cwd:root()
  }).toString());
}
function cloudflare(){
  const accounts=wrangler('whoami').accounts;
  assert.equal(accounts.length,1);
  const token=wrangler('auth','token').token;
  assert.ok(token);
  const account=accounts[0].id;
  const api=async (url,body)=>{
    const r=await fetch('https://api.cloudflare.com/client/v4/'+url,{
      method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(60000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined
    });
    if(!r.ok) throw Error('Cloudflare unavailable');
    const reply=await r.json();
    if(reply.success===false || reply.errors?.length) throw Error('Cloudflare query failed');
    return reply;
  };
  return {api,account};
}

const quote=name=>'"'+name.replaceAll('"','""')+'"';
async function snapshotD1({api,account}){
  const base='accounts/'+account+'/d1/database';
  const db=(await api(base+'?name=sitetg-system')).result.find(d=>d.name==='sitetg-system');
  const read=async sql=>(await api(base+'/'+db.uuid+'/query',{sql})).result[0].results;
  const schemaSQL="SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND sql IS NOT NULL ORDER BY name";
  const schema=await read(schemaSQL);
  const tables=schema.filter(t=>t.type==='table');
  assert.ok(tables.some(t=>t.name==='student_state'));
  const selects=[];
  for(const {name} of [...tables,{name:'sqlite_sequence'}]){
    assert.match(name,/^[a-z_][a-z_0-9]*$/i);
    const columns=await read('PRAGMA table_info('+quote(name)+')');
    assert.ok(columns.length && !columns.some(c=>c.type==='BLOB'));
    const cols=columns.map(c=>quote(c.name)).join(',');
    selects.push("SELECT '"+name+"' AS tbl,json_array("+cols+") AS item FROM "+quote(name));
  }
  // One statement gives every application table the same read snapshot.
  // D1 limits the number of terms in each compound SELECT.
  while(selects.length>4) {
    const group=selects.splice(0,4);
    selects.push('SELECT * FROM ('+group.join(' UNION ALL ')+')');
  }
  const rows=await read(selects.join(' UNION ALL '));
  assert.deepEqual(await read(schemaSQL),schema);
  return {schema,rows};
}

async function snapshotFirestore(){
  const auth=require('firebase-tools/lib/auth');
  const {Client}=require('firebase-tools/lib/apiv2');
  auth.setActiveAccount({},auth.getGlobalDefaultAccount());
  const client=new Client({urlPrefix:'https://firestore.googleapis.com',auth:true});
  const db='v1/projects/telegram-xmice/databases/(default)/documents';
  const readTime=new Date(Date.now()-10000).toISOString();
  const queue=[db],docs=[];
  async function scan(parent){
    let pageToken;
    do {
      const {body}=await client.post('/'+parent+':listCollectionIds',{pageSize:200,readTime,pageToken},
        {skipLog:{body:true,resBody:true}});
      for(const collection of body.collectionIds||[]){
        let token;
        do {
          const q=new URLSearchParams({readTime,pageSize:150,showMissing:true});
          if(token) q.set('pageToken',token);
          const result=(await client.get('/'+parent+'/'+encodeURIComponent(collection)+'?'+q,
            {skipLog:{resBody:true}})).body;
          for(const doc of result.documents||[]){
            if(doc.createTime) docs.push(doc);
            queue.push('v1/'+doc.name.split('/').map(encodeURIComponent).join('/'));
          }
          token=result.nextPageToken;
        } while(token);
      }
      pageToken=body.nextPageToken;
    } while(pageToken);
  }
  while(queue.length) await Promise.all(queue.splice(0,4).map(scan));
  assert.ok(docs.length);
  return {readTime,docs};
}

// Dry restore into a private in-memory DB. Never execute a restore against production.
function verify(snapshot){
  assert.equal(snapshot.version,1);
  const local=new DatabaseSync(':memory:');
  try {
    if(snapshot.kind==='firestore'){
      local.exec('CREATE TABLE docs(path TEXT PRIMARY KEY, document TEXT NOT NULL)');
      const put=local.prepare('INSERT INTO docs VALUES(?,?)');
      for(const doc of snapshot.docs){
        assert.ok(doc.name.startsWith('projects/telegram-xmice/databases/(default)/documents/'));
        put.run(doc.name,JSON.stringify(doc));
      }
      const get=local.prepare('SELECT document FROM docs WHERE path=?');
      for(const doc of snapshot.docs) assert.deepEqual(JSON.parse(get.get(doc.name).document),doc);
      return snapshot.docs.length;
    }
    assert.equal(snapshot.kind,'d1');
    const tables=snapshot.schema.filter(t=>t.type==='table');
    for(const t of tables) local.exec(t.sql);
    const byName=new Map([...tables,{name:'sqlite_sequence'}].map(t=>[t.name,[]]));
    for(const row of snapshot.rows) byName.get(row.tbl).push(row.item);
    for(const [name,items] of byName){
      const table=quote(name);
      if(name==='sqlite_sequence') local.exec('DELETE FROM sqlite_sequence');
      if(!items.length) continue;
      const statement=local.prepare('INSERT INTO '+table+' VALUES('+JSON.parse(items[0]).map(()=>'?').join(',')+')');
      for(const item of items) statement.run(...JSON.parse(item));
      const restored=local.prepare('SELECT * FROM '+table).all().map(row=>JSON.stringify(Object.values(row)));
      assert.deepEqual(restored.sort(),items.map(item=>JSON.stringify(JSON.parse(item))).sort());
    }
    for(const obj of snapshot.schema.filter(t=>t.type!=='table')) local.exec(obj.sql);
    assert.equal(local.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(local.prepare('PRAGMA foreign_key_check').all().length,0);
    return snapshot.rows.length;
  } finally {local.close()}
}

function save(kind,data){
  const folder=path.join(root(),'snapshots');
  fs.mkdirSync(folder,{recursive:true});
  const now=Date.now(),file=path.join(folder,kind+'-'+now+'.dpapi');
  const bytes=Buffer.from(JSON.stringify({version:1,kind,created:now,...data}));
  fs.writeFileSync(file+'.part',dpapi(bytes,'Protect'),{flag:'wx'});
  const copy=dpapi(fs.readFileSync(file+'.part'),'Unprotect');
  assert.ok(copy.equals(bytes));
  const count=verify(JSON.parse(copy));
  fs.renameSync(file+'.part',file);
  return {count,file:path.basename(file)};
}

// Re-open archived files independently of the in-memory snapshot used during save.
function auditArchives(folder=path.join(root(),'snapshots'),now=Date.now(),decode=b=>dpapi(b,'Unprotect')){
  const report={};
  for(const kind of ['d1','firestore']){
    const files=fs.readdirSync(folder).filter(f=>new RegExp('^'+kind+'-[0-9]+[.]dpapi$').test(f)).sort().reverse();
    const results=[];
    // Rotate older archives once daily, always checking the newest file as well.
    const chosen=files.slice(0,1);
    if(files.length>1) chosen.push(files[1+Math.floor(now/86400000)%(files.length-1)]);
    for(const file of chosen){
      try {
        const snapshot=JSON.parse(decode(fs.readFileSync(path.join(folder,file))));
        assert.equal(snapshot.kind,kind);
        assert.equal(file,kind+'-'+snapshot.created+'.dpapi');
        const count=verify(snapshot);
        assert.ok(count>0);
        results.push({file,count});
      } catch { results.push({file,error:'RESTORE_FAILED'}); }
    }
    report[kind]={ok:results.length>0 && results.every(r=>!r.error),results};
  }
  return report;
}

async function run(){
  fs.mkdirSync(root(),{recursive:true});
  const status={started:new Date().toISOString()};
  for (const kind of ['d1','firestore','usage']) {
    try {
      if(kind==='usage') status.usage=await require('./usage.cjs').report(cloudflare(),root());
      else status[kind]=save(kind,kind==='d1'?await snapshotD1(cloudflare()):await snapshotFirestore());
    } catch(e) {
      status[kind]={error:e.code||e.name};
      process.exitCode=1;
    }
  }
  try {
    status.restore=auditArchives();
    if(Object.values(status.restore).some(r=>!r.ok)) process.exitCode=1;
  } catch { status.restore={error:'ARCHIVE_UNAVAILABLE'}; process.exitCode=1; }
  fs.writeFileSync(path.join(root(),'status.json'),JSON.stringify(status,null,2));
  console.log(JSON.stringify(status));
}
module.exports={auditArchives,verify,snapshotD1,save,cloudflare,root};
if(require.main===module) {
  if(process.argv[2]==='--audit'){
    const report=auditArchives();
    console.log(JSON.stringify(report));
    if(Object.values(report).some(r=>!r.ok)) process.exitCode=1;
  } else if(process.argv[2]==='--verify'){
    try {
      const filename=process.argv[3];
      assert.match(filename,/^(d1|firestore)-[0-9]+\.dpapi$/);
      const raw=fs.readFileSync(path.join(root(),'snapshots',filename));
      console.log('Verified records:',verify(JSON.parse(dpapi(raw,'Unprotect'))));
    } catch { console.error('Snapshot verification failed'); process.exitCode=1; }
  } else run().catch(()=>{process.exitCode=1});
}
