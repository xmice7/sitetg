const {test} = require('node:test');
const assert = require('node:assert/strict');
const {generateKeyPairSync} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const {signSessionToken} = require('./auth.mjs');
const worker = require('./worker.js').default;
const {googleFetch} = require('./google.mjs');

function fixture(t) {
  const env = {BOT_TOKEN:'fixture', ADMIN_USER_ID:'10', GOOGLE_SERVICE_ACCOUNT:JSON.stringify({
    private_key:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}),
    client_email:'test@example.invalid', private_key_id:'test'
  })};
  const seen=[];
  const before=global.fetch;
  t.after(()=>{global.fetch=before});
  let doc={updateTime:'version1', fields:{legacy:{stringValue:'hidden'},first_seen:{integerValue:'123'},
    devices:{arrayValue:{values:[{mapValue:{fields:{id:{stringValue:'old'}}}}]}}}};
  global.fetch=async (url,init)=>{
    if(url==='https://oauth2.googleapis.com/token') return Response.json({access_token:'test-token',expires_in:3600});
    assert.equal(init.headers.get('Authorization'),'Bearer test-token');
    assert.equal(init.redirect,'manual');
    assert.equal(new URL(url).searchParams.has('key'),false);
    seen.push({url:new URL(url),method:init.method||'GET'});
    if(init.method==='PATCH'){
      const body=JSON.parse(init.body);
      doc={updateTime:'version2',fields:{...doc.fields,...body.fields}};
    }
    return Response.json(doc);
  };
  const call=async (path,id,body)=>{
    const headers=id?{Authorization:'Bearer '+await signSessionToken(id,'user',env)}:{};
    const req=new Request('https://example.invalid/api/'+path,{headers,method:body?'POST':'GET',body:JSON.stringify(body)});
    return worker.fetch(req,env,{});
  };
  return {env,seen,call};
}

test('private profiles require matching signed identity; writes preserve other devices and fields',async t=>{
  const {call,seen}=fixture(t);
  const route='profile?userId=22';
  const data={deviceId:'new',label:'Chrome',group:'ФЕП-11с',info:{legacy:'bad'}};
  assert.equal((await call(route)).status,403);
  assert.equal((await call(route,23,data)).status,403);
  assert.equal(seen.length,0);
  const {fields}=await (await call(route,22,data)).json();
  assert.equal(fields.legacy,undefined);
  assert.equal(fields.devices.arrayValue.values.length,2);
  assert.equal(fields.first_seen.integerValue,'123');
  assert.equal(seen[1].url.searchParams.get('currentDocument.updateTime'),'version1');
  assert.ok(!seen[1].url.searchParams.getAll('updateMask.fieldPaths').includes('legacy'));
  await call(route,22,data);
  assert.equal(seen.filter(r=>r.method==='PATCH').length,1);
});
test('only admin can edit group data, with no access to reserved collections',async t=>{
  const {call,seen,env}=fixture(t);
  const path='content?kind=admin&group=';
  const payload={data:{pinnedText:'hello'}};
  for(const group of ['users','sup_messages','..','a%2Fb','%2E%2E%2Fusers']) {
    assert.equal((await call(path+group,10,payload)).status,400);
  }
  assert.equal((await call(path+'fep13',22,payload)).status,403);
  assert.equal((await call(path+'fep13',10,{data:{credentials:1}})).status,400);
  assert.equal(seen.length,0);
  assert.equal((await call(path+'fep13',10,payload)).status,200);
  assert.deepEqual(seen[0].url.searchParams.getAll('updateMask.fieldPaths'),['pinnedText']);
  await assert.rejects(googleFetch(env,'https://example.invalid/'),/Unexpected API/);
});
test('anonymous views are aggregate-only and old Firestore totals are retained',async t=>{
  const {env,call,seen}=fixture(t);
  const db=new DatabaseSync(':memory:');
  db.exec(fs.readFileSync('system.sql','utf8'));
  env.SYSTEM_DB={prepare(sql){return {bind(...args){const stmt=db.prepare(sql);return {
    async run(){return stmt.run(...args)},async all(){return {results:stmt.all(...args)}}
  }}}}};
  const route='content?group=fep13&kind=stats';
  assert.equal((await call(route+'&action=view',null,{total:100})).status,200);
  assert.equal((await call(route+'&action=reset',22,{})).status,403);
  assert.equal((await call(route)).status,403);
  assert.equal(seen.length,0);
  assert.equal((await (await call(route,10)).json()).total,1);
  assert.equal(db.prepare('SELECT sum(fbRead) AS n FROM usage_hour').get().n,1);
});
