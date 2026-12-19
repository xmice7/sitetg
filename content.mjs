import {documents,googleFetch} from './google.mjs';
import {json} from './http.mjs';
import {directory} from './admin-users.mjs';

const readable = {
  admin: ['warningText','warningTitle','quicklinkName','quicklinkUrl','pinnedText','holidayMode','customLessons','deadlines'],
  lessonAnn: ['items'], scheduleMods: ['mods'],
  announcement: ['topic','text','imageUrl','updatedAt','history'],
  stats: ['total','todayDate','todayCount','history']
};
function encode(x) {
  if (x == null) return {nullValue:null};
  if (Array.isArray(x)) return {arrayValue:{values:x.map(encode)}};
  if (typeof x === 'object') return {mapValue:{fields:fields(x)}};
  if (typeof x === 'number') return Number.isSafeInteger(x)?{integerValue:String(x)}:{doubleValue:x};
  return typeof x === 'boolean'?{booleanValue:x}:{stringValue:String(x)};
}
function fields(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k,v])=>[k,encode(v)]));
}
function decode(v) {
  if (v.mapValue) return unpack(v.mapValue.fields);
  if (v.arrayValue) return (v.arrayValue.values||[]).map(decode);
  if (v.integerValue !== undefined) return Number(v.integerValue);
  return v.booleanValue ?? v.doubleValue ?? v.stringValue ?? v.timestampValue ?? null;
}
function unpack(data={}) {
  return Object.fromEntries(Object.entries(data).map(([k,v])=>[k,decode(v)]));
}
async function read(env,url) {
  const response = await googleFetch(env,url);
  if (response.status === 404) return null;
  if (!response.ok) throw Error('Read failed');
  return response.json();
}
async function patch(env,path,values,version) {
  const url = new URL(path);
  for (const name of Object.keys(values)) url.searchParams.append('updateMask.fieldPaths',name);
  if (version) url.searchParams.set('currentDocument.updateTime',version);
  if (version===null) url.searchParams.set('currentDocument.exists','false');
  const r = await googleFetch(env,url,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({fields:fields(values)})});
  if ([409,412].includes(r.status)) return null;
  if (!r.ok) throw Error('Write failed');
  return r.json();
}
function profile(doc) {
  if (!doc) return json({},404);
  const safe = directory([doc])[0].fields;
  for (const key of ['first_seen','created_at']) if (doc.fields?.[key]) safe[key]=doc.fields[key];
  return json({fields:safe});
}
function validGroup(group) {
  return typeof group==='string' && /^[\p{L}\d][\p{L}\d _().’'–-]{0,79}$/u.test(group)
    && !/^(users|sup_messages)$/i.test(group);
}
async function userProfile(request,env,auth,url) {
  const uid=url.searchParams.get('userId');
  if (!await auth.verifyUserAccess(uid,{},request,env)) return json({error:'Unauthorized'},403);
  const target=documents+'users/'+uid;
  if (request.method==='GET') return profile(await read(env,target));
  const body=await request.json().catch(()=>null);
  if (!body || typeof body.deviceId!=='string' || !/^[\w.-]{1,128}$/.test(body.deviceId||'') || typeof body.label!=='string') return json({},400);
  const now=Date.now();
  for(let attempt=0;attempt<3;attempt++) {
    const doc=await read(env,target);
    const current=unpack(doc?.fields);
    const devices=current.devices || [];
    const previous=devices.find(d=>d.id===body.deviceId);
    const group=validGroup(body.group)?body.group:current.group || 'fep13';
    if (previous && now-previous.last_seen<60000 && group===current.group && previous.label===body.label) return profile(doc);
    const update={id:uid,last_seen:now,last_seen_web:now,group,
      devices:[...devices.filter(d=>d.id!==body.deviceId),{id:body.deviceId,label:body.label.slice(0,100),last_seen:now}]};
    if (!current.first_seen) update.first_seen=current.created_at||now;
    for (const k of ['first_name','last_name','username','name','full_name','display_name','photo_url']) {
      const v=body.info?.[k];
      if (typeof v==='string' && v && !/[<>]/.test(v) && (k!=='photo_url'||v.startsWith('https://')))
        update[k]=v.slice(0,k==='photo_url'?1024:160);
    }
    const saved=await patch(env,target,update,doc?.updateTime??null);
    if (saved) return profile(saved);
  }
  return json({error:'Profile busy'},409);
}

async function stats(env,target,group,action) {
  const db=env.SYSTEM_DB;
  const day=new Date().toISOString().slice(0,10);
  if (action==='view') {
    await db.prepare('INSERT INTO page_views(group_id,day,views) VALUES(?,?,1) ON CONFLICT(group_id,day) DO UPDATE SET views=views+1').bind(group,day).run();
    return json({ok:true});
  }
  if (action==='reset') {
    await patch(env,target,{total:0,todayCount:0,todayDate:'',history:{}});
    await db.prepare('DELETE FROM page_views WHERE group_id=?').bind(group).run();
    return json({ok:true});
  }
  const prior=unpack((await read(env,target))?.fields);
  const history=prior.history||{};
  const rows=await db.prepare('SELECT day,views FROM page_views WHERE group_id=? ORDER BY day DESC').bind(group).all();
  let total=prior.total||0;
  for(const row of rows.results) {
    history[row.day]=(history[row.day]||0)+row.views;
    total+=row.views;
  }
  return json({total,todayDate:day,todayCount:history[day]||0,
    history:Object.fromEntries(Object.entries(history).sort().slice(-14))});
}

export async function handleContent(request,env,auth) {
  const url=new URL(request.url);
  if (!['GET','POST'].includes(request.method)) return json({},405);
  if (url.pathname==='/api/profile') return userProfile(request,env,auth,url);
  const group=url.searchParams.get('group'), kind=url.searchParams.get('kind');
  const write=request.method==='POST';
  const action=write?url.searchParams.get('action'):'read';
  if (!validGroup(group) || !Object.hasOwn(readable,kind)) return json({},400);
  const target=documents+encodeURIComponent(group)+'/'+kind;
  // Anonymous page views can increment only today's aggregate, never edit a document.
  if (write && kind==='stats' && action==='view') return stats(env,target,group,action);
  if (!await auth.verifyAdminAccess({},request,env)) return json({},403);
  if (kind==='stats') return stats(env,target,group,action);
  if (!write) {
    const doc=await read(env,target);
    const data=unpack(doc?.fields);
    return json({data:doc?Object.fromEntries(readable[kind].filter(k=>Object.hasOwn(data,k)).map(k=>[k,data[k]])):null,
      version:doc?.updateTime??null});
  }
  const payload=await request.json().catch(()=>null);
  const data=payload?.data;
  if (!data || typeof data!=='object' || !Object.keys(data).length ||
      Object.keys(data).some(k=>!readable[kind].includes(k))) return json({},400);
  const saved=await patch(env,target,data,payload.version);
  return saved?json({ok:true}):json({error:'Refresh before saving'},409);
}
