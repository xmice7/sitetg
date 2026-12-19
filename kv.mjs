// Global Safe KV Helpers & Circuit Breaker (survives KV free tier quota limit errors)
let kvBlockedUntil = 0;

function checkKvBlocked() {
  return Date.now() < kvBlockedUntil;
}

function handleKvError(err, op, key) {
  const msg = err?.message || String(err || '');
  if (msg.includes('429') || msg.includes('limit exceeded') || msg.includes('daily operation limit') || msg.includes('quota') || msg.includes('exceeded') || msg.includes('temporarily blocked')) {
    // Disable further KV write calls for 1 hour to prevent flooding Cloudflare and throwing unhandled errors
    kvBlockedUntil = Date.now() + 3600000;
    console.warn(`[KV CircuitBreaker] 429/Limit exceeded! Pausing KV operations. Failed ${op} for ${key}`);
  } else {
    console.warn(`[KV] ${op} failed for ${key}:`, msg);
  }
}

async function globalSafeKvPut(kv, key, val, opt) {
  if (kv?.isStudentKey?.(key)) return kv.put(key, val, opt);
  if (!kv || checkKvBlocked()) return;
  try {
    await kv.put(key, val, opt);
  } catch (e) {
    handleKvError(e, 'put', key);
  }
}

async function globalSafeKvDelete(kv, key) {
  if (kv?.isStudentKey?.(key)) return kv.delete(key);
  if (!kv || checkKvBlocked()) return;
  try {
    await kv.delete(key);
  } catch (e) {
    handleKvError(e, 'delete', key);
  }
}

async function globalSafeKvGet(kv, key) {
  if (kv?.isStudentKey?.(key)) return kv.get(key);
  if (!kv || checkKvBlocked()) return null;
  try {
    return await kv.get(key);
  } catch (e) {
    handleKvError(e, 'get', key);
    return null;
  }
}

export { checkKvBlocked, globalSafeKvGet, globalSafeKvPut, globalSafeKvDelete, handleKvError };
