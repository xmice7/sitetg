// Only the configured Firestore database may receive the service account's access token.
const project = 'projects/telegram-xmice';
export const documents = 'https://firestore.googleapis.com/v1/' + project + '/databases/(default)/documents/';
const endpoint = 'https://oauth2.googleapis.com/token';
const bytes = new TextEncoder();
const base64 = data => btoa(String.fromCharCode(...data)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const encode = value => base64(bytes.encode(JSON.stringify(value)));
let cached;
// Coalesce only within one Worker invocation. Promises cannot cross request contexts.
const pending = new WeakMap();

async function accessToken(env) {
  const now = Math.floor(Date.now()/1000);
  if (cached && cached.until > now && cached.secret === env.GOOGLE_SERVICE_ACCOUNT) return cached.value;
  const raw = env.GOOGLE_SERVICE_ACCOUNT;
  env.googleStage = 'credentials';
  const account = typeof raw === 'string' ? JSON.parse(raw.startsWith('{')?raw:atob(raw)) : raw;
  env.googleStage = 'key';
  const der = atob(account.private_key.replace(/-----[^-]+-----|\s/g,''));
  const key = await crypto.subtle.importKey('pkcs8',Uint8Array.from(der, c=>c.charCodeAt(0)),
    {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
  const input = encode({alg:'RS256',typ:'JWT',kid:account.private_key_id})+'.'+encode({
    iss: account.client_email, aud:endpoint, iat:now, exp:now+3600,
    scope:'https://www.googleapis.com/auth/datastore'
  });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,bytes.encode(input));
  env.googleStage = 'exchange';
  const response = await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},redirect:'manual',signal:AbortSignal.timeout(5000),
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:input+'.'+base64(new Uint8Array(sig))}).toString()});
  env.googleStage = 'oauth-'+response.status;
  if (!response.ok) throw Error('Google authentication failed');
  const token = await response.json();
  if (!token.access_token) throw Error('Missing service token');
  cached = {secret:env.GOOGLE_SERVICE_ACCOUNT,value:token.access_token,until:now+Number(token.expires_in)-180};
  return cached.value;
}

export async function googleFetch(env, target, options={}) {
  const url = new URL(target);
  if (!url.href.startsWith(documents)) throw Error('Unexpected API target');
  const headers = new Headers(options.headers);
  if (!pending.has(env)) pending.set(env,accessToken(env).finally(()=>pending.delete(env)));
  headers.set('Authorization','Bearer '+await pending.get(env));
  env.googleStage = 'firestore';
  const op = ({GET:'fbRead',PATCH:'fbWrite',DELETE:'fbDelete'})[options.method || 'GET'];
  if (env.metrics && op) env.metrics[op] = (env.metrics[op] || 0) + 1;
  const result = await fetch(url.href,{signal:AbortSignal.timeout(6000),...options,headers,redirect:'manual'});
  if (result.status === 401) cached = null;
  return result;
}

// One metadata-free read per 15 minutes. A missing sentinel is expected.
export async function checkFirestore(env,now) {
  if (!env.GOOGLE_SERVICE_ACCOUNT || !env.SYSTEM_DB) return;
  const prior = await env.SYSTEM_DB.prepare('SELECT checked,ok FROM firebase_health WHERE id=1').first();
  if (prior?.ok && now-prior.checked < 900000) return;
  let ok = 0;
  try {
    const r = await googleFetch(env,documents+'sitetg_health/connection?mask.fieldPaths=status');
    env.googleStage = 'read-'+r.status;
    ok = Number(r.status===404 || r.status===200);
    await r.body?.cancel();
  } catch (e) {
    if (['TypeError','TimeoutError','AbortError','DataError'].includes(e.name)) env.googleStage+='-'+e.name;
  }
  await env.SYSTEM_DB.prepare('INSERT OR REPLACE INTO firebase_health(id,checked,ok,stage) VALUES(1,?,?,?)').bind(now,ok,env.googleStage||'init').run();
}
