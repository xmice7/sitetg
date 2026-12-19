import { globalSafeKvDelete } from './kv.mjs';

const VAPID_SUBJECT = 'mailto:admin@lnu.edu.ua';

function b64uToBuf(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const b64 = (s + pad).replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bufToB64u(buf) {
  let binary = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBufs(...bufs) {
  const total = bufs.reduce((a, b) => a + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of bufs) {
    out.set(new Uint8Array(b), offset);
    offset += b.byteLength;
  }
  return out;
}

async function signVapidJwt(audience, subject = VAPID_SUBJECT, env = null) {
  const pubKeyStr = env?.VAPID_PUBLIC_KEY;
  const privKeyStr = env?.VAPID_PRIVATE_KEY;
  if (!privKeyStr || !pubKeyStr) throw Error("Web Push not configured");
  const pubBytes = b64uToBuf(pubKeyStr);
  const x = bufToB64u(pubBytes.slice(1, 33));
  const y = bufToB64u(pubBytes.slice(33, 65));

  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x,
    y,
    d: privKeyStr
  };

  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const header = bufToB64u(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = bufToB64u(new TextEncoder().encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 86400,
    sub: subject
  })));

  const unsignedToken = `${header}.${payload}`;
  const sigRaw = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(unsignedToken)
  );

  const sig = bufToB64u(new Uint8Array(sigRaw));
  return `${unsignedToken}.${sig}`;
}

async function encryptWebPushPayload(clientP256dhB64, clientAuthB64, payloadText) {
  const clientPubRaw = b64uToBuf(clientP256dhB64);
  const clientAuth = b64uToBuf(clientAuthB64);

  const clientPubKey = await crypto.subtle.importKey(
    'raw', clientPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, true, []
  );

  const serverEcdh = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']
  );
  const serverPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', serverEcdh.publicKey));

  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: clientPubKey }, serverEcdh.privateKey, 256
  ));

  const authInfo = concatBufs(
    new TextEncoder().encode('WebPush: info\0'),
    clientPubRaw,
    serverPubRaw
  );

  const sharedKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: clientAuth,
    info: authInfo
  }, sharedKey, 256));

  const salt = crypto.getRandomValues(new Uint8Array(16));

  const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cek = new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: salt,
    info: new TextEncoder().encode('Content-Encoding: aes128gcm\0')
  }, ikmKey, 128));

  const nonce = new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: salt,
    info: new TextEncoder().encode('Content-Encoding: nonce\0')
  }, ikmKey, 96));

  const plaintext = concatBufs(new TextEncoder().encode(payloadText), new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext));

  const rs = new Uint8Array([0, 0, 16, 0]);
  const idlen = new Uint8Array([serverPubRaw.byteLength]);
  return concatBufs(salt, rs, idlen, serverPubRaw, ciphertext);
}

function validPushEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      ['fcm.googleapis.com','updates.push.services.mozilla.com','push.apple.com','notify.windows.com']
        .some(domain => u.hostname === domain || u.hostname.endsWith('.'+domain));
  } catch { return false; }
}

async function sendWebPushNotification(env, subscription, payload, subKeys = []) {
  if (!validPushEndpoint(subscription?.endpoint)) return {ok:false,error:'Invalid push service'};
  if (!subscription || !subscription.endpoint) return { ok: false, error: 'No endpoint' };
  try {
    const endpointUrl = new URL(subscription.endpoint);
    const audience = endpointUrl.origin;
    const pubKeyStr = env?.VAPID_PUBLIC_KEY;
    const jwt = await signVapidJwt(audience, VAPID_SUBJECT, env);

    const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
    let bodyBytes = null;
    let headers = {
      'TTL': '86400',
      'Urgency': 'high',
      'Authorization': `vapid t=${jwt}, k=${pubKeyStr}`
    };

    if (subscription.keys && subscription.keys.p256dh && subscription.keys.auth) {
      bodyBytes = await encryptWebPushPayload(subscription.keys.p256dh, subscription.keys.auth, payloadStr);
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Encoding'] = 'aes128gcm';
    }

    const res = await fetch(subscription.endpoint, {
      redirect: "manual",
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(10000),
      body: bodyBytes
    });

    const resText = await res.text();

    // Auto-cleanup expired or invalid push subscriptions (410 Gone / 404 Not Found)
    if ((res.status === 410 || res.status === 404) && env?.PREFS_KV) {
      const keys = Array.isArray(subKeys) ? subKeys : [subKeys].filter(Boolean);
      for (const k of keys) {
        console.log(`[push] Subscription expired (${res.status}), deleting dead key: ${k}`);
        await globalSafeKvDelete(env.PREFS_KV, k);
      }
    }

    return {
      ok: res.ok,
      status: res.status,
      endpointHost: endpointUrl.host,
      resText
    };
  } catch (err) {
    console.warn('[push] sendWebPushNotification error:', err.message);
    return { ok: false, error: err.message };
  }
}

export { bufToB64u, b64uToBuf, sendWebPushNotification, validPushEndpoint };
