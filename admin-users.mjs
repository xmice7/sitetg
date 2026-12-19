import { googleFetch } from './google.mjs';
const base = 'https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users';
const allowed = new Set(['id','name','full_name','display_name','first_name','last_name','username','photo_url','last_seen','last_seen_web','last_seen_bot','group','devices']);

// Return only directory fields. In particular, never return legacy journal copies.
export function directory(documents) {
  return documents.map(doc => ({
    name:doc.name,
    fields:Object.fromEntries(Object.entries(doc.fields || {}).filter(([name])=>allowed.has(name)))
  }));
}

export async function unlink(env, body) {
  const uid = String(body?.userId || '');
  if (!/^\d+$/.test(uid)) return false;
  const url = new URL(base+'/'+uid);
  if (body.action === 'unlink-user') return (await googleFetch(env,url,{method:'DELETE'})).ok;
  if (body.action !== 'unlink-device' || !body.deviceId) return false;
  url.searchParams.set('mask.fieldPaths','devices');
  const response = await googleFetch(env,url);
  if (!response.ok) return false;
  const doc = await response.json();
  const values = (doc.fields?.devices?.arrayValue?.values || [])
    .filter(item => item.mapValue?.fields?.id?.stringValue !== body.deviceId);
  url.searchParams.set('currentDocument.updateTime',doc.updateTime);
  url.searchParams.set('updateMask.fieldPaths','devices');
  return (await googleFetch(env,url,{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({fields:{devices:{arrayValue:{values}}}})})).ok;
}
