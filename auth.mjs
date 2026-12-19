import { bufToB64u, b64uToBuf } from './web-push.mjs';

/* =========================================================================
   CRYPTOGRAPHIC AUTH, SESSION TOKENS & CREDENTIAL ENCRYPTION
   ========================================================================= */

function escHtmlTop(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function timingSafeEqualStr(a, b) {
  const s1 = String(a ?? '');
  const s2 = String(b ?? '');
  const enc = new TextEncoder();
  const b1 = enc.encode(s1);
  const b2 = enc.encode(s2);
  if (b1.byteLength !== b2.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < b1.byteLength; i++) {
    diff |= b1[i] ^ b2[i];
  }
  return diff === 0;
}

function bufToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256Raw(keyMaterial, message) {
  const enc = new TextEncoder();
  const keyData = typeof keyMaterial === 'string' ? enc.encode(keyMaterial) : keyMaterial;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(String(message)));
}

async function hmacSha256Hex(keyMaterial, message) {
  return bufToHex(await hmacSha256Raw(keyMaterial, message));
}

async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken || typeof initData !== 'string') return null;
  try {
    const params = new URLSearchParams(initData);
    if (!validAuthTime(params.get('auth_date'))) return null;
    const hash = params.get('hash');
    if (!hash) return null;
    const pairs = [];
    for (const [k, v] of params.entries()) {
      if (k !== 'hash') pairs.push(`${k}=${v}`);
    }
    pairs.sort();
    const dataCheckString = pairs.join('\n');
    const secretKey = await hmacSha256Raw('WebAppData', botToken);
    const computedHash = await hmacSha256Hex(secretKey, dataCheckString);
    if (!timingSafeEqualStr(computedHash, hash.toLowerCase())) return null;
    const userRaw = params.get('user');
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

function validAuthTime(value) {
  const age = Date.now()/1000 - Number(value);
  return Number.isFinite(age) && age >= -60 && age < 86400;
}

async function verifyTelegramWidgetAuth(authObj, botToken) {
  if (!validAuthTime(authObj?.auth_date)) return null;
  if (!authObj || !authObj.hash || !authObj.id || !botToken) return null;
  try {
    const pairs = [];
    for (const [k, v] of Object.entries(authObj)) {
      if (k !== 'hash' && k !== 'sessionToken' && v !== undefined && v !== null && v !== '') {
        pairs.push(`${k}=${v}`);
      }
    }
    pairs.sort();
    const dataCheckString = pairs.join('\n');
    const secretBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(botToken));
    const computedHash = await hmacSha256Hex(secretBuf, dataCheckString);
    if (!timingSafeEqualStr(computedHash, String(authObj.hash).toLowerCase())) return null;
    return authObj;
  } catch {
    return null;
  }
}

async function signSessionToken(uid, username, env) {
  const secret = env?.SESSION_SECRET || env?.BOT_TOKEN;
  if (!secret || !uid) return '';
  const cleanUser = String(username || '').replace(/^@/, '').toLowerCase();
  const exp = Math.floor(Date.now() / 1000) + 180 * 86400; // 180 days
  const payload = `v1.${uid}.${cleanUser}.${exp}`;
  const sig = await hmacSha256Hex(`${secret}:app_session_v1`, payload);
  return `${payload}.${sig}`;
}

async function verifySessionToken(token, env) {
  const secret = env?.SESSION_SECRET || env?.BOT_TOKEN;
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return null;
  const [, uid, username, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!uid || !exp || exp < Math.floor(Date.now() / 1000)) return null;
  const payload = `v1.${uid}.${username}.${expStr}`;
  const expectedSig = await hmacSha256Hex(`${secret}:app_session_v1`, payload);
  if (!timingSafeEqualStr(expectedSig, sig)) return null;
  return { id: String(uid), username: username || '' };
}

async function signDekanatToken(uid, userName, env) {
  const secret = env?.SESSION_SECRET || env?.BOT_TOKEN;
  if (!secret) return '';
  const cleanUid = String(uid || 'local');
  const cleanName = encodeURIComponent(String(userName || '').trim().toLowerCase());
  const exp = Math.floor(Date.now() / 1000) + 180 * 86400;
  const payload = `dk1.${cleanUid}.${cleanName}.${exp}`;
  const sig = await hmacSha256Hex(`${secret}:dekanat_tok_v1`, payload);
  return `${payload}.${sig}`;
}

async function verifyDekanatToken(token, expectedUid, env) {
  const secret = env?.SESSION_SECRET || env?.BOT_TOKEN;
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'dk1') return null;
  const [, uid, encName, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return null;
  if (expectedUid && String(uid) !== String(expectedUid)) return null;
  const payload = `dk1.${uid}.${encName}.${expStr}`;
  const expectedSig = await hmacSha256Hex(`${secret}:dekanat_tok_v1`, payload);
  if (!timingSafeEqualStr(expectedSig, sig)) return null;
  return { uid: String(uid), userName: decodeURIComponent(encName) };
}

async function deriveCredsAesKey(env) {
  const secret = env?.ENCRYPTION_KEY || env?.BOT_TOKEN;
  if (!secret) throw Error('Encryption key unavailable');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dekanat-aes-gcm:${secret}`));
  return await crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptDekanatCreds(credsObj, env) {
  try {
    const key = await deriveCredsAesKey(env);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(credsObj));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return JSON.stringify({ _enc: 1, iv: bufToB64u(iv), ct: bufToB64u(ct) });
  } catch {
    throw Error('Credential encryption failed');
  }
}

async function decryptDekanatCreds(rawStr, env) {
  if (!rawStr) return null;
  try {
    const parsed = JSON.parse(rawStr);
    if (parsed && parsed._enc === 1 && parsed.iv && parsed.ct) {
      const key = await deriveCredsAesKey(env);
      const plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64uToBuf(parsed.iv) },
        key,
        b64uToBuf(parsed.ct)
      );
      return { creds: JSON.parse(new TextDecoder().decode(plainBuf)), wasEncrypted: true };
    }
    if (parsed && parsed.user_name && parsed.user_pwd) {
      return { creds: parsed, wasEncrypted: false };
    }
  } catch {}
  return null;
}

export { hmacSha256Hex, verifyTelegramInitData, verifySessionToken, verifyDekanatToken, timingSafeEqualStr, escHtmlTop, signDekanatToken, encryptDekanatCreds, decryptDekanatCreds, verifyTelegramWidgetAuth, signSessionToken };
