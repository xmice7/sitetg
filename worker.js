import { journalTotals } from './grade-totals.mjs';
import * as adaptive from './adaptive.mjs';
import * as reconnect from './reconnect.mjs';
import * as availability from './availability.mjs';
import { googleFetch, checkFirestore } from './google.mjs';
import { handleContent } from './content.mjs';
import { checkKvBlocked, globalSafeKvGet, globalSafeKvPut, handleKvError, globalSafeKvDelete } from './kv.mjs';
import { hmacSha256Hex, verifyTelegramInitData, verifySessionToken, verifyDekanatToken, timingSafeEqualStr, escHtmlTop, signDekanatToken, encryptDekanatCreds, decryptDekanatCreds, verifyTelegramWidgetAuth, signSessionToken } from './auth.mjs';
import { isGradeTooOld, makeGradeKey, collectAllGradeKeys, saveUserKnownGradeKeys, getUserKnownGradeKeys, findNewGrades, getGradesFingerprint } from './grade-history.mjs';
import { memorySentNotifs, memoryDekanatCreds, memoryDekanatCache, memoryDekanatLastChecked, memoryAvatarCache, memoryUserSyncCache } from './worker-cache.mjs';
import { sendWebPushNotification, validPushEndpoint } from './web-push.mjs';
import { CORS_HEADERS, json } from './http.mjs';
import { fetchDekanatGrades, currentPlan, GRADE_REQUEST_LIMIT } from './dekanat-client.mjs';
import { fetchAllFirestoreUsers, normGroup } from './firestore-users.mjs';
import { handleScheduleRoutes, getKyivDateParts } from './schedule.mjs';
import { handleTelegramUpdate } from './telegram-bot.mjs';
import { isCoursework } from './grades-parser.mjs';

import * as adminUsers from './admin-users.mjs';
import * as system from './system.mjs';
import * as login from './login.mjs';
/*
      ██╗          ██╗     ██╗
      ██║          ╚██╗   ██╔╝
      ██║           ╚██╗ ██╔╝ 
      ██║            ╚████╔╝  
      ██║             ╚██╔╝   
      ██║             ██╔██╗  
      ██║            ██╔╝ ╚██╗ 
      ██║           ██╔╝   ╚██╗
      ██████████╗  ██╔╝     ╚██╗
      ██████████║  ╚═╝       ╚═╝
      ╚═════════╝               
*/

let memoryCronLastRun = null;          // { ts, cron }
let memoryCredsIndex = null;           // { ts, keys: string[] }

const CREDS_INDEX_KEY = 'dekanat_creds_index';
const CREDS_INDEX_RAM_TTL_MS = 60 * 1000;
const CREDS_INDEX_KV_TTL_MS = 6 * 3600 * 1000;

async function getDekanatCredsKeyList(kv, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && memoryCredsIndex && Array.isArray(memoryCredsIndex.keys) && (now - memoryCredsIndex.ts) < CREDS_INDEX_RAM_TTL_MS) {
    return memoryCredsIndex.keys;
  }
  if (!kv || checkKvBlocked()) {
    return memoryCredsIndex?.keys || [];
  }
  if (!forceRefresh) {
    try {
      const rawIdx = await globalSafeKvGet(kv, CREDS_INDEX_KEY);
      if (rawIdx) {
        const parsed = JSON.parse(rawIdx);
        if (parsed && Array.isArray(parsed.keys) && (now - (parsed.ts || 0)) < CREDS_INDEX_KV_TTL_MS) {
          memoryCredsIndex = parsed;
          return parsed.keys;
        }
      }
    } catch {}
  }

  // Paginated KV list (only executed every ~6h or on force refresh)
  const keys = [];
  let cursor;
  try {
    do {
      const page = await kv.list({ prefix: 'dekanat_creds:', ...(cursor ? { cursor } : {}) });
      for (const k of (page.keys || [])) {
        if (k?.name) keys.push(k.name);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    keys.sort();
    const indexObj = { ts: now, keys };
    memoryCredsIndex = indexObj;
    await globalSafeKvPut(kv, CREDS_INDEX_KEY, JSON.stringify(indexObj), { expirationTtl: 7 * 86400 });
    return keys;
  } catch (e) {
    handleKvError(e, 'list', 'dekanat_creds:');
    return memoryCredsIndex?.keys || [];
  }
}

async function updateDekanatCredsIndex(kv, userId, action = 'add') {
  if (!userId) return;
  const keyName = `dekanat_creds:${userId}`;
  try {
    if (!memoryCredsIndex && kv && !checkKvBlocked()) {
      const rawIdx = await globalSafeKvGet(kv, CREDS_INDEX_KEY);
      if (rawIdx) {
        const parsed = JSON.parse(rawIdx);
        if (parsed && Array.isArray(parsed.keys)) {
          memoryCredsIndex = parsed;
        }
      }
    }
    if (!memoryCredsIndex || !Array.isArray(memoryCredsIndex.keys)) return;

    const set = new Set(memoryCredsIndex.keys);
    const had = set.has(keyName);
    if (action === 'add' && !had) {
      set.add(keyName);
    } else if (action === 'remove' && had) {
      set.delete(keyName);
    } else {
      return; // No change -> skip KV write!
    }

    const updated = { ts: Date.now(), keys: Array.from(set).sort() };
    memoryCredsIndex = updated;
    if (kv && !checkKvBlocked()) {
      await globalSafeKvPut(kv, CREDS_INDEX_KEY, JSON.stringify(updated), { expirationTtl: 7 * 86400 });
    }
  } catch {}
}

async function signedAvatar(uid,env) {
  if (!env.WORKER_URL || !env.BOT_TOKEN) return '';
  const sig = await hmacSha256Hex(env.BOT_TOKEN, 'avatar:'+uid);
  return env.WORKER_URL+'/avatar/'+uid+'?sig='+sig;
}

async function resolveVerifiedUser(body, request, env) {
  const initData = body?.initData || request?.headers?.get('X-Telegram-Init-Data') || '';
  if (initData && env?.BOT_TOKEN) {
    const tgUser = await verifyTelegramInitData(initData, env.BOT_TOKEN);
    if (tgUser && tgUser.id) {
      return { id: String(tgUser.id), username: String(tgUser.username || '').toLowerCase().replace(/^@/, '') };
    }
  }
  const authHeader = request?.headers?.get('Authorization') || '';
  const bearerTok = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const sessTok = body?.sessionToken || bearerTok || '';
  if (sessTok) {
    const sessUser = await verifySessionToken(sessTok, env);
    if (sessUser && sessUser.id) return sessUser;
  }
  return null;
}

async function verifyUserAccess(targetUid, body, request, env) {
  if (!targetUid) return false;
  if (!env?.BOT_TOKEN || !/^\d+$/.test(String(targetUid))) return false;
  const verified = await resolveVerifiedUser(body, request, env);
  if (verified && String(verified.id) === String(targetUid)) return true;
  return false;
}

async function verifyDekanatAccess(targetUid, body, request, env) {
  if (await verifyUserAccess(targetUid, body, request, env)) return true;
  if (targetUid && body?.dekanatToken && /^\d+$/.test(String(targetUid))) {
    const dk = await verifyDekanatToken(body.dekanatToken, targetUid, env);
    if (dk) return true;
  }
  return false;
}

async function verifyAdminAccess(body, request, env) {
  const verified = await resolveVerifiedUser(body, request, env);
  if (env.ADMIN_USER_ID && verified?.id && String(verified.id) === String(env.ADMIN_USER_ID)) return true;
  const pass = body?.adminPass || request.headers.get('X-Admin-Password');
  return Boolean(typeof pass === 'string' && pass && env.BROADCAST_PASSWORD &&
    timingSafeEqualStr(pass, env.BROADCAST_PASSWORD));
}

async function areNotifsEnabled(env, userId) {
  if (!env?.PREFS_KV || !userId) return true;
  try {
    const val = await globalSafeKvGet(env.PREFS_KV, `notifs_enabled:${userId}`);
    return val !== "0" && val !== "false";
  } catch {
    return true;
  }
}

async function notifyTelegramNewGrade(env, tgChatId, newGradeInfo) {
  if (!tgChatId) return { delivered: false, disabled: false, permanentFailure: false, subrequestsUsed: 0 };
  const { subject, teacher, category, categoryLabel, value, date, total, isAbsence, occurrence } = newGradeInfo;

  // 1. Check if user disabled notifications
  const enabled = await areNotifsEnabled(env, tgChatId);
  if (!enabled) {
    console.log(`[notif] Notifications disabled by user ${tgChatId}, skipping`);
    return { delivered: false, disabled: true, permanentFailure: false, subrequestsUsed: 0 };
  }

  // 2. Reject notifications for dates older than 6 months (180 days - whole semester window)
  if (!newGradeInfo.isTest && isGradeTooOld(date, 180)) {
    console.log(`[notif] Grade date too old (${date}), skipping alert:`, subject, value);
    return { delivered: true, disabled: false, permanentFailure: false, alreadySent: true, subrequestsUsed: 0 };
  }

  // 3. Check deduplication BEFORE sending, using RAM + dekanat_known_grades (plus legacy notif_sent read)
  const gradeKey = newGradeInfo.gradeKey || makeGradeKey(subject, category, date, value, occurrence || 1);
  const memNotifKey = `${tgChatId}:${gradeKey}`;
  const dedupeKey = `notif_sent:${tgChatId}:${gradeKey}`;

  if (!newGradeInfo.isTest) {
    if (memorySentNotifs.has(memNotifKey)) {
      console.log("[notif] Skipping duplicate alert (in RAM dedupe cache):", memNotifKey);
      return { delivered: true, disabled: false, permanentFailure: false, alreadySent: true, subrequestsUsed: 0 };
    }
    if (env.PREFS_KV && !checkKvBlocked()) {
      try {
        const alreadySent = await globalSafeKvGet(env.PREFS_KV, dedupeKey);
        if (alreadySent) {
          memorySentNotifs.add(memNotifKey);
          console.log("[notif] Skipping duplicate alert (already sent in KV):", dedupeKey);
          return { delivered: true, disabled: false, permanentFailure: false, alreadySent: true, subrequestsUsed: 0 };
        }
      } catch (e) {}
    }
  }

  const sSubj = escHtmlTop(subject);
  const sTeach = escHtmlTop(teacher);
  const sCat = escHtmlTop(category);
  const sCatLbl = escHtmlTop(categoryLabel);
  const sDate = escHtmlTop(date);
  const sVal = escHtmlTop(value);
  const sTotal = escHtmlTop(total);

  let htmlText;
  if (newGradeInfo.isTest) {
    htmlText =
      `🔔 <b>Тестове сповіщення від додатку «Розклад ФЕП»!</b>\n\n` +
      `✅ Система сповіщень успішно активна та перевірена.\n` +
      `⏱ Вдень орієнтовний інтервал перевірки — 20 хвилин.\n\n` +
      `🎓 <b>Зразок сповіщення про оцінку:</b>\n` +
      `📖 <b>Предмет:</b> Фізика напівпровідників\n` +
      `👨‍🏫 <b>Викладач:</b> проф. Корж\n` +
      `📊 <b>Оцінка:</b> <b>+5 б.</b> (Лаб — Лабораторні роб.)\n` +
      `📈 <b>Поточний бал:</b> <b>95 / 100</b>\n\n` +
      `Переглянути журнал: у додатку в розділі «Корисне» ➡️ «Мої бали» ↗️`;
  } else if (isAbsence || value === 'Н' || value === 'н') {
    htmlText =
      `⚠️ <b>Новий пропуск (Н-ка) з предмета «${sSubj}»!</b>\n\n` +
      `📖 <b>Предмет:</b> ${sSubj}\n` +
      (teacher && teacher !== '—' ? `👨‍🏫 <b>Викладач:</b> ${sTeach}\n` : '') +
      `🚫 <b>Зафіксовано:</b> <b>Н (пропуск заняття)</b>\n` +
      (category ? `📌 <b>Тип заняття:</b> ${sCat}${categoryLabel && categoryLabel !== category ? ` (${sCatLbl})` : ''}\n` : '') +
      (date ? `📅 <b>Дата:</b> ${sDate}\n` : '') +
      (total ? `📈 <b>Поточний бал з предмета:</b> <b>${sTotal} / 100</b>\n` : '') +
      `\nПереглянути журнал та графік пропусків: у додатку в розділі «Корисне» ➡️ «Мої бали» ↗️`;
  } else {
    htmlText =
      `🎓 <b>Нова оцінка з предмета «${sSubj}»!</b>\n\n` +
      `📖 <b>Предмет:</b> ${sSubj}\n` +
      (teacher && teacher !== '—' ? `👨‍🏫 <b>Викладач:</b> ${sTeach}\n` : '') +
      `📊 <b>Оцінка:</b> <b>+${sVal} б.</b> (${sCat}${categoryLabel && categoryLabel !== category ? ` — ${sCatLbl}` : ''})\n` +
      (date ? `📅 <b>Дата:</b> ${sDate}\n` : '') +
      (total ? `📈 <b>Поточний бал з предмета:</b> <b>${sTotal} / 100</b>\n` : '') +
      `\nПереглянути журнал: у додатку в розділі «Корисне» ➡️ «Мої бали» ↗️`;
  }

  let tgDelivered = false;
  let pushDelivered = false;
  let permanentFailure = false;
  let subrequestsUsed = 0;

  // 4. Send Telegram notification using safe HTML mode
  if (env.BOT_TOKEN) {
    try {
      subrequestsUsed++;
      const tgRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        redirect: "manual",
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: tgChatId,
          text: htmlText,
          parse_mode: "HTML"
        })
      });
      const tgJson = await tgRes.json().catch(() => null);
      tgDelivered = Boolean(tgJson?.ok);
      if (!tgDelivered) {
        if (tgJson && (tgJson.error_code === 403 || tgJson.error_code === 400)) {
          permanentFailure = true;
        }
        console.warn("[notif] Telegram sendMessage rejected:", tgJson?.description || tgRes.status);
      }
    } catch (err) {
      console.error("notifyTelegramNewGrade error:", err);
    }
  }

  // 5. Send Web Push to iPhone / PWA
  if (env.PREFS_KV && !newGradeInfo.skipPush) {
    try {
      const rawSub = await globalSafeKvGet(env.PREFS_KV, `push_sub:${tgChatId}`);
      if (rawSub) {
        const sub = JSON.parse(rawSub);
        const pushTitle = newGradeInfo.isTest
          ? '🔔 Розклад ФЕП | Додаток'
          : ((isAbsence || value === 'Н' || value === 'н') ? `⚠️ Пропуск: ${subject}` : `🎓 Нова оцінка: ${subject}`);
        const pushBody = newGradeInfo.isTest
          ? '✅ Тестове сповіщення від PWA додатку успішно працює на твоєму iPhone!'
          : ((isAbsence || value === 'Н' || value === 'н')
            ? `Зафіксовано Н (${category}${date ? ` від ${date}` : ''})`
            : `+${value} б. (${category} — ${categoryLabel}${date ? `, ${date}` : ''})`);
        const keysToClean = [];
        if (tgChatId) keysToClean.push(`push_sub:${tgChatId}`);
        subrequestsUsed++;
        const pushRes = await sendWebPushNotification(env, sub, {
          title: pushTitle,
          body: pushBody,
          url: './#grades',
          tag: `grade-${subject}-${date}-${value}-${occurrence || 1}`
        }, keysToClean);
        pushDelivered = Boolean(pushRes?.ok);
      }
    } catch (pushErr) {
      console.warn("[push] WebPush error:", pushErr.message);
    }
  }

  // A successful Web Push must not suppress a Telegram retry.
  const delivered = env.BOT_TOKEN ? tgDelivered : pushDelivered;
  if (!newGradeInfo.isTest && delivered) {
    memorySentNotifs.add(memNotifKey);
    if (memorySentNotifs.size > 2000) {
      const first = memorySentNotifs.values().next().value;
      memorySentNotifs.delete(first);
    }
  }

  return { delivered, pushDelivered, disabled: false, permanentFailure, alreadySent: false, subrequestsUsed };
}

async function handleDekanatRoutes(request, env, ctx) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/dekanat')) return null;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const kv = env.PREFS_KV;

  // 1. POST /dekanat/login-check
  if (url.pathname === '/dekanat/login-check' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
    const { user_name, user_pwd, userId } = body || {};
    if (userId && String((await resolveVerifiedUser(body, request, env))?.id || '') !== String(userId))
      return json({error:'AUTH_REQUIRED'},401);

    if (!user_name || !user_pwd) {
      return json({ ok: false, error: 'Вкажіть прізвище та пароль (№ залікової книжки)' }, 400);
    }

    try {
      if (userId && env.RECONNECT_GUARD==='enabled' && (!kv || checkKvBlocked()))
        return json({ok:false,error:'Не вдалося зберегти підключення. Спробуйте пізніше.'},503);
      const parsedData = await fetchDekanatGrades(user_name, user_pwd);
      const dekanatToken = await signDekanatToken(userId || 'local', user_name, env);

      if (kv && userId && (env.RECONNECT_GUARD==='enabled' || !checkKvBlocked())) {
        const encryptedCreds = await encryptDekanatCreds({ user_name, user_pwd }, env);
        // Do not resume polling if the new credentials failed to persist.
        if (env.RECONNECT_GUARD==='enabled') await kv.put(`dekanat_creds:${userId}`,encryptedCreds);
        else await globalSafeKvPut(kv, `dekanat_creds:${userId}`, encryptedCreds);
        await updateDekanatCredsIndex(kv, userId, 'add');
        await globalSafeKvPut(kv, `dekanat_cache:${userId}`, JSON.stringify({ ts: Date.now(), data: parsedData }));
        const initialKeys = collectAllGradeKeys(parsedData.subjects);
        await saveUserKnownGradeKeys(kv, userId, initialKeys);
        if (env.RECONNECT_GUARD==='enabled') await reconnect.reset(env.SYSTEM_DB,userId);
      }

      if (userId) {
        const sUid = String(userId);
        memoryDekanatCreds.set(sUid, { user_name, user_pwd });
        memoryDekanatCache.set(sUid, { ts: Date.now(), data: parsedData });
      }

      return json({
        ok: true,
        data: parsedData,
        dekanatToken,
        lastSync: Date.now()
      });
    } catch (err) {
      if (err.message === 'AUTH_INVALID_CREDENTIALS') {
        return json({ ok: false, error: 'Ви невірно вказали прізвище або пароль (№ залікової книжки).' }, 401);
      }
      return json({ ok: false, error: 'Сервер Деканату ЛНУ тимчасово недоступний. Спробуйте пізніше.' }, 502);
    }
  }

  // 2. POST /dekanat/grades
  if (url.pathname === '/dekanat/grades' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
    let { user_name, user_pwd, userId, forceRefresh, clientKnownKeys } = body || {};
    const sUid = userId ? String(userId) : null;

    if (!sUid && !user_pwd) return json({error:'NO_CREDENTIALS'},401);
    if (sUid && !(await verifyDekanatAccess(sUid, body, request, env)))
      return json({ok:false,error:'AUTH_REQUIRED'},401);

    if (sUid && env.RECONNECT_GUARD==='enabled' && await reconnect.paused(env.SYSTEM_DB,sUid))
      return json({ok:false,error:'AUTH_INVALID_CREDENTIALS'},401);

    let cached = sUid ? memoryDekanatCache.get(sUid) : null;
    if ((!cached || forceRefresh || kv?.isStudentKey) && kv && userId && (kv.isStudentKey || !checkKvBlocked())) {
      try {
        const rawCache = await globalSafeKvGet(kv, `dekanat_cache:${userId}`);
        if (rawCache) {
          const stored = JSON.parse(rawCache);
          if (kv.isStudentKey || !cached || stored?.ts >= cached.ts) cached = stored;
          if (cached && sUid) memoryDekanatCache.set(sUid, cached);
        }
        else if (kv.isStudentKey) cached = null;
      } catch {
        if (kv.isStudentKey) return json({ok:false,error:'STORAGE_UNAVAILABLE'},503);
      }
    }

    if (!user_name || !user_pwd) {
      if (sUid && memoryDekanatCreds.has(sUid)) {
        const c = memoryDekanatCreds.get(sUid);
        user_name = c.user_name;
        user_pwd = c.user_pwd;
      } else if (kv && userId && !checkKvBlocked()) {
        try {
          const rawCreds = await globalSafeKvGet(kv, `dekanat_creds:${userId}`);
          const dec = await decryptDekanatCreds(rawCreds, env);
          if (dec?.creds) {
            user_name = dec.creds.user_name;
            user_pwd = dec.creds.user_pwd;
            if (sUid) memoryDekanatCreds.set(sUid, dec.creds);
            if (!dec.wasEncrypted) {
              const upgraded = await encryptDekanatCreds(dec.creds, env);
              await globalSafeKvPut(kv, `dekanat_creds:${userId}`, upgraded);
            }
          }
        } catch {}
      }
    }

    if (!user_name || !user_pwd) {
      return json({ ok: false, error: 'NO_CREDENTIALS' }, 401);
    }

    const dekanatToken = await signDekanatToken(sUid || 'local', user_name, env);

    // Never serve a legacy journal-derived list or a previous semester.
    const previousDelivery = !body.user_pwd && cached?.pending?.length ? cached : null;
    if (!currentPlan(cached?.data)) cached = null;
    if (body.user_pwd && cached) {
      const stored = memoryDekanatCreds.get(sUid) ||
        (await decryptDekanatCreds(await globalSafeKvGet(kv, `dekanat_creds:${sUid}`), env))?.creds;
      if (stored?.user_name !== user_name || stored?.user_pwd !== user_pwd) cached = null;
    }
    const CACHE_TTL_MS = 20 * 60 * 1000;
    let lastComplete=cached?.ts || 0;
    if (cached && !body.user_pwd && env.PORTAL_MONITOR==='enabled') {
      const status=await env.SYSTEM_DB.prepare(`SELECT state,
        (SELECT checked FROM grade_success WHERE cache_key=?) AS checked FROM portal_health WHERE id=1`)
        .bind('dekanat_cache:'+sUid).first();
      lastComplete=Math.max(lastComplete,status?.checked||0);
      if (status?.state==='down') return json({ok:true,data:journalTotals(cached.data),userName:user_name,
        dekanatToken,cached:true,offline:true,lastSync:lastComplete});
    }
    if (!body.user_pwd && !forceRefresh && cached && cached.data && cached.data.absencesVersion === 2 && (Date.now() - lastComplete < CACHE_TTL_MS)) {
      return json({
        ok: true,
        data: journalTotals(cached.data),
        userName: user_name,
        dekanatToken,
        cached: true,
        lastSync: lastComplete
      });
    }

    try {
      const subreqCounter = { count: 0 };
      const freshData = await fetchDekanatGrades(user_name, user_pwd, {
        subreqCounter, cachedData: cached?.data, refreshPlan: Boolean(forceRefresh)
      });

      if (forceRefresh && env.metrics) env.metrics.manual++;
      // Persist encrypted credentials only if missing, unencrypted, or actually changed (saves KV writes on cold starts!)
      if (body?.user_pwd && kv && userId && !checkKvBlocked()) {
        const sId = String(userId);
        if (!memoryDekanatCreds.has(sId)) {
          let needsWrite = true;
          let isNew = false;
          try {
            const rawExisting = await globalSafeKvGet(kv, `dekanat_creds:${userId}`);
            if (!rawExisting) {
              isNew = true;
            } else {
              const decExisting = await decryptDekanatCreds(rawExisting, env);
              if (
                decExisting?.wasEncrypted &&
                decExisting?.creds?.user_name === user_name &&
                decExisting?.creds?.user_pwd === user_pwd
              ) {
                needsWrite = false;
              }
            }
          } catch {}
          memoryDekanatCreds.set(sId, { user_name, user_pwd });
          if (needsWrite) {
            const encCreds = await encryptDekanatCreds({ user_name, user_pwd }, env);
            await globalSafeKvPut(kv, `dekanat_creds:${userId}`, encCreds);
            if (isNew) await updateDekanatCredsIndex(kv, userId, 'add');
          }
        }
      }

      if (userId) {
        const result = await syncGradeNotifications(env, userId, cached || previousDelivery, freshData, subreqCounter,
          Array.isArray(clientKnownKeys) ? clientKnownKeys : []);
        if (result.pendingCount && result.added && env.GRADE_CHECKS) {
          // Manual refreshes need the same early retry as scheduled checks.
          try {
            await env.GRADE_CHECKS.send({ keys: [`dekanat_creds:${userId}`] }, { delaySeconds: 120 });
          } catch {
            console.warn('[grades] retry deferred to the next scheduled check');
          }
        }
      }

      if (freshData.partialFetch && cached && !cached.data.partialFetch)
        return json({ok:true,data:journalTotals(cached.data),userName:user_name,dekanatToken,cached:true,offline:true,lastSync:lastComplete});
      return json({
        ok: true,
        data: freshData,
        userName: user_name,
        dekanatToken,
        cached: false,
        lastSync: Date.now()
      });
    } catch (err) {
      if (err.message === 'AUTH_INVALID_CREDENTIALS') {
        return json({ ok: false, error: 'AUTH_INVALID_CREDENTIALS' }, 401);
      }
      if (cached && cached.data) {
        return json({
          ok: true,
          data: journalTotals(cached.data),
          userName: user_name,
          dekanatToken,
          cached: true,
          offline: true,
          lastSync: lastComplete
        });
      }
      return json({ ok: false, error: 'Сервер Деканату ЛНУ тимчасово недоступний.' }, 502);
    }
  }

  // 3. POST /dekanat/logout
  if (url.pathname === '/dekanat/logout' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { body = {}; }
    const { userId } = body || {};
    if (userId) {
      const okAuth = await verifyDekanatAccess(userId, body, request, env);
      if (!okAuth) return json({ ok: false, error: 'Unauthorized' }, 403);
      const sUid = String(userId);
      memoryDekanatCreds.delete(sUid);
      memoryDekanatCache.delete(sUid);
      memoryDekanatLastChecked.delete(sUid);
      if (kv && !checkKvBlocked()) {
        await globalSafeKvDelete(kv, `dekanat_creds:${userId}`);
        await globalSafeKvDelete(kv, `dekanat_cache:${userId}`);
        await updateDekanatCredsIndex(kv, userId, 'remove');
        if (env.RECONNECT_GUARD==='enabled') await reconnect.reset(env.SYSTEM_DB,userId);
      }
    }
    return json({ ok: true });
  }

  // 4. POST /dekanat/settings
  if (url.pathname === '/dekanat/settings' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { body = {}; }
    const { userId, notifsEnabled } = body || {};
    if (userId) {
      const okAuth = await verifyDekanatAccess(userId, body, request, env);
      if (!okAuth) return json({ ok: false, error: 'Unauthorized' }, 403);
      if (kv && !checkKvBlocked()) {
        await globalSafeKvPut(kv, `notifs_enabled:${userId}`, notifsEnabled ? "1" : "0");
      }
    }
    return json({ ok: true, notifsEnabled: !!notifsEnabled });
  }

  // 5. GET /dekanat/settings
  if (url.pathname === '/dekanat/settings' && request.method === 'GET') {
    const userId = url.searchParams.get('userId');
    if (!(await verifyUserAccess(userId, {}, request, env))) return json({error:'Unauthorized'},401);
    const enabled = await areNotifsEnabled(env, userId);
    return json({ ok: true, notifsEnabled: enabled });
  }

  // 6. POST /dekanat/cron-run (protected admin trigger)
  if (url.pathname === '/dekanat/cron-run' && request.method === 'POST') {
    let body = {};
    if (request.method === 'POST') { try { body = await request.json(); } catch {} }
    if (!(await verifyAdminAccess(body, request, env))) {
      return json({ ok: false, error: 'Unauthorized' }, 403);
    }
    const force = url.searchParams.get('force') !== '0';
    let lastRun = memoryCronLastRun;
    if (!lastRun && kv) {
      const lastRunRaw = await globalSafeKvGet(kv, 'cron_last_run');
      try { if (lastRunRaw) lastRun = JSON.parse(lastRunRaw); } catch {}
    }
    const res = await runDekanatAutoCheck(env, ctx, { force });
    const {users, ...totals} = res;
    return json({ ...totals, lastCronTrigger: lastRun });
  }

  // 7. POST /dekanat/test-notify (protected admin trigger)
  if (url.pathname === '/dekanat/test-notify' && request.method === 'POST') {
    let body = {};
    if (request.method === 'POST') { try { body = await request.json(); } catch {} }
    if (!(await verifyAdminAccess(body, request, env))) {
      return json({ ok: false, error: 'Unauthorized' }, 403);
    }
    const targetId = String(env.ADMIN_USER_ID);
    await notifyTelegramNewGrade(env, targetId, {
      subject: 'Фізика напівпровідників',
      teacher: 'проф. Корж',
      category: 'Лаб',
      categoryLabel: 'Лабораторні роб.',
      value: '5',
      date: new Date().toLocaleDateString('uk-UA'),
      total: 95,
      isAbsence: false,
      isTest: true
    });
    return json({ ok: true, sentTo: targetId });
  }

  return json({ error: 'Not found' }, 404);
}

async function handlePushRoutes(request, env, ctx) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/push')) return null;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const kv = env.PREFS_KV;

  // GET /push/vapid-key
  if (url.pathname === '/push/vapid-key' && request.method === 'GET') {
    return json({ publicKey: env?.VAPID_PUBLIC_KEY });
  }

  if (['/push/subscribe','/push/unsubscribe','/push/test'].includes(url.pathname) && request.method === 'POST') {
    const body = await request.json().catch(()=>null);
    const user = await resolveVerifiedUser(body,request,env);
    if (!user || String(user.id) !== String(body?.userId)) return json({error:'Unauthorized'},401);
    const key = 'push_sub:'+user.id;
    if (!kv || checkKvBlocked()) return json({error:'Unavailable'},503);
    if (url.pathname === '/push/unsubscribe') {
      await kv.delete(key);
      return json({ok:true});
    }
    if (url.pathname === '/push/subscribe') {
      const sub = body.subscription;
      if (!validPushEndpoint(sub?.endpoint) || !sub.keys?.auth || !sub.keys?.p256dh)
        return json({error:'Invalid subscription'},400);
      const encoded = JSON.stringify(sub);
      if (await kv.get(key) !== encoded) await kv.put(key,encoded,{expirationTtl:31536000});
      return json({ok:true});
    }
    const raw = await kv.get(key);
    if (!raw) return json({ok:false,error:'No subscription found'},404);
    const result = await sendWebPushNotification(env,JSON.parse(raw),{
      title:'Розклад ФЕП | Деканат', body:'🔔 Тестове сповіщення', url:'./#grades'
    },[key]);
    return json({ok:result.ok, status:result.status});
  }

  // GET /push/list (protected admin endpoint)
  if (url.pathname === '/push/list' && request.method === 'GET') {
    if (!(await verifyAdminAccess({}, request, env))) {
      return json({ error: 'Unauthorized' }, 403);
    }
    if (!kv) return json({ count: 0 });
    const listed = await kv.list({ prefix: 'push_sub:' });
    return json({ count: listed.keys.length });
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    return system.measured('http',env,ctx, scoped => handleRequest(request,scoped,ctx));
  },
  async scheduled(event, env, ctx) {
    return system.measured('cron',env,ctx, scoped => scheduledChecks(event,scoped,ctx));
  },
  async queue(batch, env, ctx) {
    return system.measured('consumed',env,ctx, scoped => consumeChecks(batch,scoped,ctx));
  }
};

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: CORS_HEADERS,
      });
    }

    if (url.pathname === '/api/content' || url.pathname === '/api/profile') {
      try { return await handleContent(request, env, {verifyUserAccess, verifyAdminAccess}); }
      catch { return json({error:'Storage unavailable'},503); }
    }
    if (url.pathname === '/api/admin/users') {
      if (!await verifyAdminAccess({},request,env)) return json({error:'Unauthorized'},403);
      if (request.method === 'GET') return json({documents:adminUsers.directory(await fetchAllFirestoreUsers(env))});
      if (request.method === 'POST') {
        const ok = await adminUsers.unlink(env,await request.json().catch(()=>null));
        return json({ok},ok?200:400);
      }
      return json({error:'Method not allowed'},405);
    }
    if (url.pathname === '/api/admin/system') {
      if (request.method !== 'GET') return json({error:'Method not allowed'},405);
      if (!await verifyAdminAccess({},request,env)) return json({error:'Unauthorized'},403);
      if (!env.SYSTEM_DB) return json({error:'Monitoring unavailable'},503);
      const stats=await system.snapshot(env.SYSTEM_DB);
      if (env.GOOGLE_SERVICE_ACCOUNT) stats.firebase=await env.SYSTEM_DB.prepare('SELECT checked,ok FROM firebase_health WHERE id=1').first();
      if (env.PORTAL_MONITOR==='enabled') {
        const keys=await getDekanatCredsKeyList(env.PREFS_KV);
        stats.portal=await availability.dashboard(env.SYSTEM_DB,keys,stats.now);
      }
      return json(stats);
    }
    if (url.pathname === '/api/admin/journal') {
      if (request.method !== 'GET') return json({ ok: false, error: 'Method not allowed' }, 405);
      if (!await verifyAdminAccess({}, request, env)) return json({ ok: false, error: 'Unauthorized' }, 403);

      const kv = env.PREFS_KV;
      const targetUid = url.searchParams.get('userId');
      const forceRefresh = url.searchParams.get('refresh') === '1';

      if (!targetUid) {
        const keys = await getDekanatCredsKeyList(kv, forceRefresh);
        const connectedIds = [...new Set(
          (keys || [])
            .map(k => String(k || '').replace(/^dekanat_creds:/, ''))
            .filter(id => /^\d+$/.test(id))
        )];

        const dirMap = new Map();
        try {
          const docs = adminUsers.directory(await fetchAllFirestoreUsers(env));
          for (const doc of docs) {
            const f = doc.fields || {};
            const docId = String(f.id?.stringValue || (doc.name ? doc.name.split('/').pop() : '')).trim();
            if (!docId) continue;
            const firstName = (f.first_name?.stringValue || '').trim();
            const lastName = (f.last_name?.stringValue || '').trim();
            const username = (f.username?.stringValue || '').replace(/^@/, '').trim();
            const name = (f.name?.stringValue || f.full_name?.stringValue || [firstName, lastName].filter(Boolean).join(' ')).trim();
            dirMap.set(docId, {
              id: docId,
              name,
              username,
              photo_url: f.photo_url?.stringValue || '',
              group: f.group?.stringValue || '',
              last_seen: parseInt(f.last_seen?.integerValue || f.last_seen?.doubleValue || '0', 10) || 0
            });
          }
        } catch {}

        const cacheMap = new Map();
        const missingNameIds = [];
        const otherUncachedIds = [];
        for (const uid of connectedIds) {
          const mem = memoryDekanatCache.get(uid);
          if (mem?.data) {
            cacheMap.set(uid, mem);
          } else {
            const dir = dirMap.get(uid);
            if (!dir?.name) missingNameIds.push(uid);
            else otherUncachedIds.push(uid);
          }
        }

        const MAX_LIST_KV_READS = 20;
        if (kv && !checkKvBlocked()) {
          const toRead = [...missingNameIds, ...otherUncachedIds].slice(0, MAX_LIST_KV_READS);
          for (const uid of toRead) {
            if (checkKvBlocked()) break;
            try {
              const raw = await globalSafeKvGet(kv, `dekanat_cache:${uid}`);
              if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                  cacheMap.set(uid, parsed);
                  memoryDekanatCache.set(uid, parsed);
                }
              }
            } catch {}
          }
        }

        const users = connectedIds.map(uid => {
          const dir = dirMap.get(uid);
          const cached = cacheMap.get(uid);
          const scores = journalTotals(cached?.data);
          const studentName = String(cached?.data?.studentName || '').trim();
          const dirName = String(dir?.name || '').trim();
          return {
            userId: uid,
            studentName,
            name: dirName || studentName,
            username: dir?.username || '',
            photo_url: dir?.photo_url || '',
            group: cached?.data?.group || dir?.group || '',
            average: scores?.weightedAverage || scores?.average || null,
            totalAbsences: typeof cached?.data?.totalAbsences === 'number' ? cached.data.totalAbsences : null,
            subjectsCount: Array.isArray(cached?.data?.subjects) ? cached.data.subjects.length : null,
            lastSync: cached?.ts || 0
          };
        });

        users.sort((a, b) => {
          const aLabel = (a.studentName || a.name || a.username || '').trim();
          const bLabel = (b.studentName || b.name || b.username || '').trim();
          if (Boolean(aLabel) !== Boolean(bLabel)) return aLabel ? -1 : 1;
          if (aLabel && bLabel) return aLabel.localeCompare(bLabel, 'uk');
          return a.userId.localeCompare(b.userId);
        });

        return json({ ok: true, users, total: users.length });
      }

      if (!/^\d+$/.test(targetUid)) {
        return json({ ok: false, error: 'Invalid userId' }, 400);
      }

      let cached = memoryDekanatCache.get(targetUid) || null;
      if ((!cached || forceRefresh) && kv && !checkKvBlocked()) {
        try {
          const rawCache = await globalSafeKvGet(kv, `dekanat_cache:${targetUid}`);
          if (rawCache) {
            const stored = JSON.parse(rawCache);
            if (!cached || (stored?.ts || 0) >= (cached?.ts || 0)) cached = stored;
            if (cached?.data) memoryDekanatCache.set(targetUid, cached);
          }
        } catch {}
      }

      if (!forceRefresh && cached?.data && currentPlan(cached.data) && cached.data.absencesVersion === 2) {
        return json({
          ok: true,
          userId: targetUid,
          data: journalTotals(cached.data),
          cached: true,
          lastSync: cached.ts || 0
        });
      }

      if (env.RECONNECT_GUARD==='enabled' && await reconnect.paused(env.SYSTEM_DB,targetUid))
        return json({ok:false,error:'AUTH_INVALID_CREDENTIALS'},401);
      let creds = memoryDekanatCreds.get(targetUid) || null;
      if (!creds && kv && !checkKvBlocked()) {
        try {
          const rawCreds = await globalSafeKvGet(kv, `dekanat_creds:${targetUid}`);
          const dec = await decryptDekanatCreds(rawCreds, env);
          if (dec?.creds?.user_name && dec?.creds?.user_pwd) {
            creds = dec.creds;
            memoryDekanatCreds.set(targetUid, creds);
          }
        } catch {}
      }

      if (!creds?.user_name || !creds?.user_pwd) {
        if (cached?.data) {
          return json({
            ok: true,
            userId: targetUid,
            data: journalTotals(cached.data),
            cached: true,
            offline: true,
            lastSync: cached.ts || 0
          });
        }
        return json({ ok: false, error: 'USER_NOT_CONNECTED' }, 404);
      }

      try {
        // Read-only admin inspection: never overwrite dekanat_cache or dekanat_known_grades in KV.
        const freshData = await fetchDekanatGrades(creds.user_name, creds.user_pwd, {
          subreqCounter: { count: 0 },
          cachedData: currentPlan(cached?.data) ? cached.data : null,
          refreshPlan: forceRefresh
        });
        return json({
          ok: true,
          userId: targetUid,
          data: freshData,
          cached: false,
          lastSync: Date.now()
        });
      } catch (err) {
        if (err.message === 'AUTH_INVALID_CREDENTIALS') {
          if (cached?.data) {
            return json({
              ok: true,
              userId: targetUid,
              data: journalTotals(cached.data),
              cached: true,
              offline: true,
              staleAuth: true,
              lastSync: cached.ts || 0
            });
          }
          return json({ ok: false, error: 'AUTH_INVALID_CREDENTIALS' }, 401);
        }
        if (cached?.data) {
          return json({
            ok: true,
            userId: targetUid,
            data: journalTotals(cached.data),
            cached: true,
            offline: true,
            lastSync: cached.ts || 0
          });
        }
        return json({ ok: false, error: 'Сервер Деканату ЛНУ тимчасово недоступний.' }, 502);
      }
    }
    const scheduleResponse = await handleScheduleRoutes(request, env, ctx);
    if (scheduleResponse) return scheduleResponse;

    const dekanatResponse = await handleDekanatRoutes(request, env, ctx);
    if (dekanatResponse) return dekanatResponse;

    const pushResponse = await handlePushRoutes(request, env, ctx);
    if (pushResponse) return pushResponse;

    // --- POST /auth/session: Verify Telegram MiniApp initData or Login Widget & return signed sessionToken ---
    if (url.pathname === "/auth/session" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Bad JSON" }, 400); }
      if (!env?.BOT_TOKEN) return json({ error: "Server not configured" }, 500);

      let verified = null;
      if (body?.initData) {
        verified = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      } else if (body?.widgetUser) {
        verified = await verifyTelegramWidgetAuth(body.widgetUser, env.BOT_TOKEN);
      }
      if (!verified || !verified.id) {
        return json({ ok: false, error: "Invalid signature" }, 401);
      }
      const sessionToken = await signSessionToken(verified.id, verified.username || "", env);
      return json({
        ok: true,
        sessionToken,
        user: {
          id: String(verified.id),
          first_name: verified.first_name || "",
          last_name: verified.last_name || "",
          username: verified.username || "",
          photo_url: verified.photo_url || await signedAvatar(verified.id,env),
          sessionToken
        }
      });
    }

    if (url.pathname === '/gen-code' && request.method === 'POST') {
      return json({ok:true,...await login.issue(env.SYSTEM_DB)});
    }
    if (url.pathname === '/auth' || url.pathname === '/auth-code') {
      const direct = url.pathname === '/auth';
      const body = request.method === 'POST' ? await request.json().catch(()=>({})) : {};
      const identity = direct
        ? await login.redeem(env.SYSTEM_DB,url.searchParams.get('token'),'link')
        : await login.redeem(env.SYSTEM_DB,body?.code,body?.proof);
      if (!identity) return json({error:'Not confirmed'},404);
      return json({...identity,sessionToken:await signSessionToken(identity.id,identity.username,env)});
    }

    if (url.pathname.startsWith("/avatar/")) {
      const userId = url.pathname.split("/")[2];
      const token = env.BOT_TOKEN;
      if (!token || !/^\d+$/.test(userId) ||
          !timingSafeEqualStr(url.searchParams.get('sig') || '',await hmacSha256Hex(token,'avatar:'+userId)))
        return new Response("Not found", {status:404});

      // 1. Instant RAM Cache for avatar (0ms)
      if (memoryAvatarCache.has(userId)) {
        const cached = memoryAvatarCache.get(userId);
        if (cached && (Date.now() - (cached.ts || 0) < 3600000)) {
          return new Response(cached.buffer, {
            headers: {
              "Content-Type": cached.contentType || "image/jpeg",
              "Cache-Control": "private, max-age=3600",
              ...CORS_HEADERS,
            },
          });
        }
      }

      try {
        const photoRes = await fetch(
          `https://api.telegram.org/bot${token}/getUserProfilePhotos?user_id=${userId}&limit=1`,
          { signal: AbortSignal.timeout(4000) }
        );
        const photoData = await photoRes.json();
        const fileId = photoData?.result?.photos?.[0]?.[0]?.file_id;
        if (!fileId) return new Response("No photo", { status: 404 });

        const fileRes = await fetch(
          `https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`,
          { signal: AbortSignal.timeout(4000) }
        );
        const fileData = await fileRes.json();
        const filePath = fileData?.result?.file_path;
        if (!filePath) return new Response("No file path", { status: 404 });

        const imgRes = await fetch(
          `https://api.telegram.org/file/bot${token}/${filePath}`,
          { signal: AbortSignal.timeout(5000) }
        );
        if (!imgRes.ok) return new Response("Fetch error", { status: 502 });

        const imgBuffer = await imgRes.arrayBuffer();
        const contentType = imgRes.headers.get("Content-Type") || "image/jpeg";

        if (memoryAvatarCache.size > 200) {
          const firstKey = memoryAvatarCache.keys().next().value;
          memoryAvatarCache.delete(firstKey);
        }
        memoryAvatarCache.set(userId, { buffer: imgBuffer, contentType, ts: Date.now() });

        return new Response(imgBuffer, {
          headers: {
            "Content-Type": contentType,
            "Cache-Control": "private, max-age=3600",
            ...CORS_HEADERS,
          },
        });
      } catch (e) {
        console.error("Avatar proxy error:", e);
        return new Response("Error", { status: 500, headers: CORS_HEADERS });
      }
    }

    if (url.pathname === "/user-sync") {
      const kv = env.PREFS_KV;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          ...CORS_HEADERS,
        }
      });

      if (request.method === "GET") {
        const uid = url.searchParams.get("uid");
        if (!uid) return jsonRes({ error: "Missing uid" }, 400);
        if (!(await verifyUserAccess(uid, {}, request, env))) {
          return jsonRes({ ok: false, error: "Unauthorized" }, 401);
        }

        if (!kv?.isStudentKey && memoryUserSyncCache.has(uid)) {
          return jsonRes({ ok: true, data: memoryUserSyncCache.get(uid) });
        }

        if (kv && (kv.isStudentKey || !checkKvBlocked())) {
          try {
            const raw = await globalSafeKvGet(kv, `user_sync:${uid}`);
            const parsed = raw ? JSON.parse(raw) : null;
            if (parsed) memoryUserSyncCache.set(uid, parsed);
            return jsonRes({ ok: true, data: parsed });
          } catch (e) {
            return jsonRes({ ok: false, error:'STORAGE_UNAVAILABLE' },503);
          }
        }
        return jsonRes({ ok: false, error:'STORAGE_UNAVAILABLE' },503);
      }

      if (request.method === "POST") {
        let body;
        try { body = await request.json(); }
        catch { return jsonRes({ error: "Bad JSON" }, 400); }

        const { uid, data } = body || {};
        if (!uid || !data) return jsonRes({ error: "Missing uid or data" }, 400);
        if (!(await verifyUserAccess(uid, body, request, env))) {
          return jsonRes({ ok: false, error: "Unauthorized" }, 401);
        }

        try {
          let prevObj = kv?.isStudentKey ? null : memoryUserSyncCache.get(uid);
          if (!prevObj && kv && (kv.isStudentKey || !checkKvBlocked())) {
            try {
              const rawPrev = await globalSafeKvGet(kv, `user_sync:${uid}`);
              if (rawPrev) {
                prevObj = JSON.parse(rawPrev);
                memoryUserSyncCache.set(uid, prevObj);
              }
            } catch (e) { if (kv.isStudentKey) throw e; }
          }
          if (prevObj) {
            const { updatedAt: prevTs, ...prevRest } = prevObj;
            const { updatedAt: _newTs, ...nextRest } = data;
            if (JSON.stringify(prevRest) === JSON.stringify(nextRest)) {
              return jsonRes({ ok: true, updatedAt: prevTs || Date.now(), unchanged: true });
            }
          }

          const payload = {
            ...data,
            updatedAt: Date.now()
          };
          if (!kv || (!kv.isStudentKey && checkKvBlocked())) throw Error('STORAGE_UNAVAILABLE');

          if (kv && (kv.isStudentKey || !checkKvBlocked())) {
            await globalSafeKvPut(kv, `user_sync:${uid}`, JSON.stringify(payload), { expirationTtl: 15552000 });
          }

          memoryUserSyncCache.set(uid, payload);
          return jsonRes({ ok: true, updatedAt: payload.updatedAt });
        } catch (e) {
          return jsonRes({ ok:false, error:'SYNC_RETRY' },e.message==='D1_CONFLICT'?409:503);
        }
      }

      return jsonRes({ error: "Method not allowed" }, 405);
    }

    if (url.pathname === "/donations" && request.method === "GET") {
      const kv = env.PREFS_KV;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        }
      });

      let list = [];
      if (kv) {
        try {
          const raw = await kv.get("stars_leaderboard");
          if (raw) list = JSON.parse(raw);
        } catch {}
      }

      return jsonRes({ok:true,donors:list.map(({name,group,badge,stars})=>({name,group,badge,stars}))});
    }

    if (url.pathname === "/create-stars-invoice" && request.method === "POST") {
      const token = env.BOT_TOKEN;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        }
      });
      if (!token) return jsonRes({ error: "BOT_TOKEN not configured" }, 500);

      let body;
      try { body = await request.json(); } catch { return jsonRes({ error: "Bad JSON" }, 400); }

      const actor = await resolveVerifiedUser(body,request,env);
      if (!actor || String(actor.id) !== String(body?.uid)) return jsonRes({error:'Unauthorized'},401);
      const stars = Number(body?.stars);
      if (!Number.isSafeInteger(stars) || stars < 1 || stars > 10000) return jsonRes({error:'Invalid amount'},400);
      const uid = String(body?.uid || "").trim();

      const title = stars === 1 ? "Кава для розкладу" : stars <= 5 ? "Піца для розкладу" : stars <= 15 ? "Меценат ФЕП" : "Легенда факультету";
      const desc = `${stars} ⭐️ на підтримку хостингу та розробки розкладу ФЕП`;
      const payload = JSON.stringify({ uid, stars, ts: Date.now() });

      try {
        const r = await fetch(`https://api.telegram.org/bot${token}/createInvoiceLink`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title,
            description: desc,
            payload,
            currency: "XTR",
            prices: [{ label: `${stars} Stars`, amount: stars }]
          })
        });
        const res = await r.json();
        if (!res.ok) {
          return jsonRes({ error: res.description || "Failed to create invoice link" }, 400);
        }
        return jsonRes({ ok: true, invoiceLink: res.result });
      } catch (e) {
        return jsonRes({ error: e.message }, 500);
      }
    }

    if (url.pathname === "/sync-bot-groups") {
      if (request.method !== 'POST' || !(await verifyAdminAccess({},request,env))) return json({error:'Unauthorized'},403);
      const kv = env.PREFS_KV;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        }
      });
      const hasFirestore = !!env.GOOGLE_SERVICE_ACCOUNT;
      if (!kv) return jsonRes({ ok: false, error: "Missing KV" }, 500);

      try {
        const cursor = url.searchParams.get("cursor") || undefined;
        let synced = 0;
        const LEGACY = { fep11: "ФЕП-11с", fep12: "ФЕП-12с", fep13: "ФЕП-13с" };
        const page = await kv.list({ prefix: "u:", limit: 25, cursor });
        const token = env.BOT_TOKEN;
        const tasks = page.keys.map(async (key) => {
          const uid = key.name.slice(2);
          if (!uid) return false;
          let grp = "";
          try {
            const raw = await kv.get(key.name);
            if (raw) {
              const p = JSON.parse(raw);
              grp = p?.group || "";
            }
          } catch {}
          if (LEGACY[grp]) grp = LEGACY[grp];

          if (!hasFirestore) return false;

          let name = "";
          let username = "";
          let firstName = "";
          let lastName = "";
          try {
            const rawInfo = await kv.get("uinfo:" + uid);
            if (rawInfo) {
              const inf = JSON.parse(rawInfo);
              name = inf.name || "";
              username = (inf.username || "").replace(/^@/, "");
              if (!grp && inf.group) grp = inf.group;
            }
          } catch {}

          if ((!name && !username) && token) {
            try {
              const tgRes = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ chat_id: uid }),
                signal: AbortSignal.timeout(2500)
              });
              if (tgRes.ok) {
                const tgData = await tgRes.json();
                if (tgData.ok && tgData.result) {
                  firstName = tgData.result.first_name || "";
                  lastName = tgData.result.last_name || "";
                  username = (tgData.result.username || "").replace(/^@/, "");
                  name = [firstName, lastName].filter(Boolean).join(" ") || (username ? `@${username}` : "Студент");
                  await kv.put("uinfo:" + uid, JSON.stringify({ id: uid, name, username, group: grp }), { expirationTtl: 86400 * 30 });
                }
              }
            } catch {}
          }

          const fullName = name || [firstName, lastName].filter(Boolean).join(" ") || (username ? `@${username}` : "");
          const displayName = username
            ? (fullName && fullName !== `@${username}` ? `${fullName} (@${username})` : `@${username}`)
            : (fullName || "Користувач");

          const fields = { id: { stringValue: uid } };
          const updateMask = ["id"];
          if (grp) { fields.group = { stringValue: grp }; updateMask.push("group"); }
          if (firstName) { fields.first_name = { stringValue: firstName }; updateMask.push("first_name"); }
          if (lastName) { fields.last_name = { stringValue: lastName }; updateMask.push("last_name"); }
          if (username) { fields.username = { stringValue: username }; updateMask.push("username"); }
          if (fullName) { fields.name = { stringValue: fullName }; fields.full_name = { stringValue: fullName }; updateMask.push("name", "full_name"); }
          if (displayName) { fields.display_name = { stringValue: displayName }; updateMask.push("display_name"); }

          const maskParams = updateMask.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
          const firestoreUrl =
            `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uid}` +
            `?${maskParams}`;

          const res = await googleFetch(env,firestoreUrl, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ fields }),
            signal: AbortSignal.timeout(6000)
          });
          return res.ok;
        });

        const results = await Promise.all(tasks);
        synced = results.filter(Boolean).length;

        return jsonRes({ ok: true, synced, cursor: page.list_complete ? null : page.cursor, done: page.list_complete });
      } catch (e) {
        return jsonRes({ ok: false, error: e.message }, 500);
      }
    }

    // --- /api/admin GET and POST for Web App Admin settings sync & KV fallback ---
    if (url.pathname === "/api/admin") {
      const kv = env.PREFS_KV;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        }
      });

      if (request.method === "GET") {
        const groupParam = url.searchParams.get("group") || "fep13";
        const groupKey = "admin:" + groupParam.toLowerCase();
        let data = {};
        if (kv) {
          try {
            const raw = await globalSafeKvGet(kv, groupKey);
            if (raw) data = JSON.parse(raw);
          } catch {}
        }
        return jsonRes({ ok: true, data });
      }

      if (request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return jsonRes({ error: "Bad JSON" }, 400); }
        const { group = "fep13", data } = body || {};

        const isAuthed = await verifyAdminAccess(body, request, env);
        if (!isAuthed) return jsonRes({ error: "Unauthorized" }, 403);

        const groupKey = "admin:" + String(group).toLowerCase();
        let current = {};
        if (kv) {
          try {
            const raw = await globalSafeKvGet(kv, groupKey);
            if (raw) current = JSON.parse(raw);
          } catch {}
        }
        const merged = Object.assign({}, current, data || {});
        if (kv) {
          await globalSafeKvPut(kv, groupKey, JSON.stringify(merged));
        }
        return jsonRes({ ok: true, data: merged });
      }
    }

    if (url.pathname === "/broadcast" && request.method === "POST") {
      const kv = env.PREFS_KV;
      const token = env.BOT_TOKEN;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        }
      });

      if (!token) return jsonRes({ error: "BOT_TOKEN not configured" }, 500);

      let body;
      try { body = await request.json(); }
      catch { return jsonRes({ error: "Bad JSON" }, 400); }

      const { group = "all", text } = body || {};
      const isAuthed = await verifyAdminAccess(body, request, env);
      if (!isAuthed) {
        return jsonRes({ error: "Unauthorized" }, 403);
      }

      const cleanText = String(text || "").trim();
      if (!cleanText) {
        return jsonRes({ error: "Повідомлення не може бути порожнім" }, 400);
      }

      const targetGroup = String(group || "all").trim();
      const isAll = !targetGroup || targetGroup.toLowerCase() === "all";

      const headerPrefix = !isAll
        ? `📢 *Оголошення для групи ${targetGroup}:*\n\n`
        : `📢 *Загальне оголошення:*\n\n`;
      const fullMessage = `${headerPrefix}${cleanText}`;

      const sendTg = async (chatId, msg) => {
        try {
          let r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: msg, parse_mode: "Markdown" }),
          });
          let res = await r.json().catch(() => null);
          if (!res?.ok) {
            r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ chat_id: chatId, text: msg }),
            });
            res = await r.json().catch(() => null);
          }
          return Boolean(res?.ok);
        } catch {
          return false;
        }
      };

      try {
        const result = { total: 0, sent: 0, failed: 0 };
        let users = [];
        const hasFirestore = !!env.GOOGLE_SERVICE_ACCOUNT;
        if (hasFirestore) {
          try {
            const docs = await fetchAllFirestoreUsers(env);
            users = docs.map(doc => {
              const f = doc.fields || {};
              const id = f.id?.stringValue || doc.name.split("/").pop();
              const grp = f.group?.stringValue || "";
              return { id: String(id), group: grp };
            });
          } catch (e) {
            console.error("Firestore broadcast fetch error:", e);
          }
        }

        if (!users.length && kv) {
          let cursor;
          do {
            const page = await kv.list({ prefix: "u:", cursor });
            for (const key of page.keys) {
              const uid = key.name.slice(2);
              if (uid) {
                let grp = "";
                try {
                  const raw = await kv.get(key.name);
                  if (raw) {
                    const p = JSON.parse(raw);
                    grp = p?.group || "";
                  }
                } catch {}
                users.push({ id: uid, group: grp });
              }
            }
            cursor = page.list_complete ? undefined : page.cursor;
          } while (cursor);
        }

        for (const u of users) {
          if (!u.id) continue;

          if (!isAll) {
            const userGroup = (u.group || "").trim();
            if (normGroup(userGroup) !== normGroup(targetGroup)) {
              continue;
            }
          }

          result.total++;
          const ok = await sendTg(u.id, fullMessage);
          if (ok) result.sent++; else result.failed++;
          await new Promise(r => setTimeout(r, 40));
        }

        return jsonRes({ ok: true, ...result });
      } catch (e) {
        console.error("broadcast error:", e);
        return jsonRes({ error: e.message || "Failed to broadcast" }, 500);
      }
    }

    if (url.pathname === "/api/send_dm" && request.method === "POST") {
      const kv = env.PREFS_KV;
      const token = env.BOT_TOKEN;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
      });
      if (!token) return jsonRes({ error: "BOT_TOKEN not configured" }, 500);

      let body;
      try { body = await request.json(); } catch { return jsonRes({ error: "Bad JSON" }, 400); }
      const { target, text } = body || {};

      const isAuthed = await verifyAdminAccess(body, request, env);
      if (!isAuthed) return jsonRes({ error: "Unauthorized" }, 401);

      if (!target || !text) return jsonRes({ error: "Missing target or text" }, 400);

      let targetUid = String(target).trim();
      if (targetUid.startsWith("@") || isNaN(targetUid)) {
        if (kv) {
          const cached = await globalSafeKvGet(kv, "uname:" + targetUid.replace(/^@/, "").toLowerCase());
          if (cached) targetUid = cached;
        }
      }

      let r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: targetUid, text }),
      });
      let data = await r.json().catch(() => null);
      return jsonRes(data || { ok: false }, data?.ok ? 200 : 400);
    }

    if (url.pathname === "/bot-old") {
      return new Response("OK");
    }

    if (request.method !== "POST") return new Response(url.pathname === '/' ? 'OK' : 'Not found',{status:url.pathname === '/' ? 200 : 404});

    const tgSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!env.WEBHOOK_SECRET || !timingSafeEqualStr(tgSecret,env.WEBHOOK_SECRET)) {
      return new Response("Forbidden", { status: 403 });
    }

    return handleTelegramUpdate(request, env, ctx, { syncGradeNotifications, signedAvatar });
}

async function scheduledChecks(event,env,ctx) {
    const now = Date.now();
    memoryCronLastRun = { ts: now, cron: event?.cron || '' };
    const minute = Math.floor((event.scheduledTime || now) / 60000);
    if (env?.PREFS_KV && !checkKvBlocked() && minute % 180 === 0) {
      await globalSafeKvPut(env.PREFS_KV, 'cron_last_run', JSON.stringify(memoryCronLastRun));
    }
    if (env.SYSTEM_DB) ctx.waitUntil(system.maintenance(env,now).catch(()=>console.warn('[system] maintenance failed')));
    if (env.GOOGLE_SERVICE_ACCOUNT && env.SYSTEM_DB) {
      await checkFirestore(env,now).catch(()=>console.warn('[system] Firestore check unavailable'));
    }
    if (env.RECONNECT_GUARD==='enabled')
      ctx.waitUntil(reconnect.deliver(env,now).catch(()=>console.warn('[grades] reconnect notice unavailable')));
    const dispatch=slot=>dispatchGradeChecks(env,event.scheduledTime||now,slot);
    if (env.PORTAL_MONITOR==='enabled') return availability.tick(env,now,dispatch);
    return dispatch();
}

async function consumeChecks(batch,env,ctx) {
    // max_batch_size=1 gives each pair its own external request budget.
    for (const message of batch.messages) {
      const monitor=env.PORTAL_MONITOR==='enabled';
      // A complete recovery sweep replaces delayed jobs from before the outage.
      if (monitor && await availability.paused(env.SYSTEM_DB)) {
        message.ack();
        continue;
      }
      const keys = message.body.keys;
      const result = await runDekanatAutoCheck(env, ctx, {
        keys, round:message.body.scheduledAt, skipMs: 0, reverse: message.attempts > 1
      });
      const users = result.users || [];
      const upstreamErrors = users.filter(u => u.partialFetch || (u.error && u.error !== 'AUTH_INVALID_CREDENTIALS'));
      if (env.metrics) {
        env.metrics.checks += users.filter(u => !u.error && !u.partialFetch && !u.skipped).length;
        env.metrics.failures += users.filter(u => u.error || u.partialFetch).length;
        await system.recordFailures(env.SYSTEM_DB,users,message.attempts).catch(()=>console.warn('[grades] diagnostic unavailable'));
        if (env.metrics.checks) env.metrics.lastCheck = Date.now();
        if (upstreamErrors.length || env.metrics.checks)
          await system.report(env.SYSTEM_DB,upstreamErrors.length > 0).catch(()=>console.warn('[system] health unavailable'));
      }
      if (monitor) {
        await availability.trackChecks(env,users,Date.now());
        if (users.some(u=>u.error==='DEKANAT_MAINTENANCE')) {
          message.ack();
          continue;
        }
      }
      const failed = !result.ok || result.users?.some(u =>
        u.partialFetch || u.pendingCount || u.skipped === 'subrequest_budget' ||
        (u.error && u.error !== 'AUTH_INVALID_CREDENTIALS'));
      if (failed) {
        console.warn('[grades] retry requested', {
          attempt: message.attempts, checked: result.checkedCount, requests: result.subrequestsUsed
        });
        if (env.metrics) env.metrics.retried++;
        message.retry({ delaySeconds: 120 });
      } else {
        message.ack();
      }
    }
}

// Stable minute buckets. Two complete night rounds start at 01:00 and 04:30 Kyiv.
function gradeSlot({hour, minute}) {
  if (hour < 1 || hour >= 8) return minute % 20;
  const offset = ((hour - 1) * 60 + minute) % 210;
  return offset < 200 && offset % 10 === 0 ? offset / 10 : null;
}

async function dispatchGradeChecks(env, scheduledTime, recoverySlot) {
  const local = getKyivDateParts(new Date(scheduledTime));
  let slot = recoverySlot ?? gradeSlot(local);
  if (env.ADAPTIVE_CHECKS!=='enabled' && recoverySlot == null && slot !== null && env.SYSTEM_DB) {
    const state = await system.health(env.SYSTEM_DB).catch(()=>null);
    if (state?.until_ms > scheduledTime && (local.hour < 1 || local.hour >= 8)) {
      // Serve all 20 buckets at half speed during a multi-batch failure.
      if (local.minute % 2) return;
      slot = Math.floor((local.hour*60+local.minute)/2)%20;
    }
  }
  if (slot === null) return;
  if (checkKvBlocked()) throw new Error('KV blocked');
  const keys = await getDekanatCredsKeyList(env.PREFS_KV);
  // Filter after bucketing, so a pause cannot move another student's time slot.
  const bucket = keys.filter((_, index) => index % 20 === slot);
  const selected = env.ADAPTIVE_CHECKS==='enabled'
    ? await adaptive.plan(env.SYSTEM_DB,keys,scheduledTime,local,slot,recoverySlot!=null)
    : env.RECONNECT_GUARD==='enabled' ? await reconnect.eligible(env.SYSTEM_DB,bucket) : bucket;
  const jobs = [];
  for (let i = 0; i < selected.length; i += 2) {
    jobs.push({
      body: { keys: selected.slice(i, i + 2), scheduledAt: scheduledTime },
      delaySeconds: Math.floor(60 * i / (2 * Math.ceil(selected.length / 2)))
    });
  }
  if (!jobs.length) return;
  try { await env.GRADE_CHECKS.sendBatch(jobs); }
  catch (error) {
    if (env.ADAPTIVE_CHECKS==='enabled') {
      await env.SYSTEM_DB.prepare('DELETE FROM grade_dispatch WHERE dispatched=?')
        .bind(Math.floor(scheduledTime/60000)*60000).run();
    }
    throw error;
  }
}

// Keep undelivered grades outside the public grades data in the same atomic snapshot.
// A refresh can show a grade immediately without acknowledging Telegram delivery.
async function syncGradeNotifications(env, userId, cached, freshData, counter, clientKeys = []) {
  const kv = env.PREFS_KV;
  // A manual and scheduled fetch can finish in either order in the same isolate.
  const latest = memoryDekanatCache.get(String(userId));
  if (!kv?.isStudentKey && cached && latest?.ts > cached.ts && currentPlan(latest.data)) cached = latest;
  const previous = cached?.data?.subjects;
  // An unchanged full journal cannot introduce new grades. Keep pending retries on the full path.
  if (kv?.isStudentKey && previous && !cached.pending?.length && !freshData.partialFetch &&
      !cached.data.partialFetch && getGradesFingerprint(cached.data)===getGradesFingerprint(freshData)) {
    const ts=Date.now();
    memoryDekanatCache.set(String(userId),{ts,data:freshData,pending:[]});
    memoryDekanatLastChecked.set(String(userId),ts);
    return {added:0,deliveredAny:false,pendingCount:0};
  }
  const known = await getUserKnownGradeKeys(kv, userId);
  const baseline = !Array.isArray(previous) && !known.size && !clientKeys.length;
  const waiting = new Map((cached?.pending || []).map(g => [g.gradeKey, g]));
  for (const key of clientKeys) if (!waiting.has(key)) known.add(key);
  for (const key of collectAllGradeKeys(previous || [])) {
    if (!waiting.has(key)) known.add(key);
  }
  const added = baseline ? [] : findNewGrades(previous, freshData.subjects, known, 180);
  for (const grade of added) if (!waiting.has(grade.gradeKey)) waiting.set(grade.gradeKey, grade);

  let deliveredAny = false;
  let changed = false;
  const active = new Map(freshData.subjects.map(s => [s.subject, s]));
  for (const [key, grade] of waiting) {
    if (known.has(key) || !active.has(grade.subject)) {
      waiting.delete(key);
      continue;
    }
    if (counter.count + 2 > GRADE_REQUEST_LIMIT) break;
    if (isCoursework(grade.subject)) grade.teacher = active.get(grade.subject).supervisor || '';
    const send=skipPush=>notifyTelegramNewGrade(env,userId,skipPush?{...grade,skipPush:true}:grade);
    const result=env.ADAPTIVE_CHECKS==='enabled'
      ? await adaptive.deliver(env.SYSTEM_DB,userId,key,send) : await send();
    counter.count += result.subrequestsUsed || 0;
    if (result.delivered || result.disabled || result.permanentFailure || result.alreadySent) {
      known.add(key);
      waiting.delete(key);
      changed = true;
      if (result.delivered && !result.alreadySent && env.metrics) env.metrics.sent++;
      deliveredAny ||= result.delivered;
    } else {
      if (result.pushDelivered) grade.skipPush = true;
      break;
    }
  }
  if (baseline && !freshData.partialFetch) {
    for (const key of collectAllGradeKeys(freshData.subjects)) known.add(key);
    changed = known.size > 0;
  }
  if (changed) await saveUserKnownGradeKeys(kv, userId, known);

  const pending = [...waiting.values()];
  const record = { ts: Date.now(), data: freshData, pending };
  // Never replace the last complete snapshot with a failed fetch.
  const persisted = freshData.partialFetch && cached ? { ...cached, pending } : record;
  if (kv && (Boolean(cached?.data?.partialFetch)!==Boolean(persisted.data.partialFetch) ||
      getGradesFingerprint(cached?.data) !== getGradesFingerprint(persisted.data) ||
      JSON.stringify(cached?.pending || []) !== JSON.stringify(pending))) {
    await globalSafeKvPut(kv, `dekanat_cache:${userId}`, JSON.stringify(persisted));
  }
  if (!freshData.partialFetch) {
    memoryDekanatCache.set(String(userId), record);
    memoryDekanatLastChecked.set(String(userId), record.ts);
  }
  return { added: added.length, deliveredAny, pendingCount: pending.length };
}

async function runDekanatAutoCheck(env, ctx, options = {}) {
  if (checkKvBlocked()) return { ok: false, reason: "KV blocked" };
  const kv = env?.PREFS_KV;
  if (!kv) return { ok: false, reason: "No PREFS_KV binding" };

  // ── Exact DST-aware Kyiv time (UTC+2 winter / UTC+3 summer automatically) ──
  const kp = getKyivDateParts();
  const kyivHour = kp.hour;
  const isNight = kyivHour >= 1 && kyivHour < 8;

  const SKIP_IF_NEWER_MS = options.skipMs ?? 15 * 60000;

  let checkedCount = 0;
  let newGradesTotal = 0;
  const userResults = [];
  const subreqCounter = { count: 0 };
  let allKeyNames = [];

  try {
    allKeyNames = options.keys || await getDekanatCredsKeyList(kv, Boolean(options.force));
    // The admin trigger runs one pair locally. Scheduled work comes from the queue.
    const start = Math.floor(Date.now() / 60000) * 2;
    const selectedKeys = options.keys ? [...options.keys] :
      Array.from({ length: Math.min(2, allKeyNames.length) }, (_, i) => allKeyNames[(start + i) % allKeyNames.length]);
    if (options.reverse) selectedKeys.reverse();
    for (const keyName of selectedKeys) {
      if (subreqCounter.count >= GRADE_REQUEST_LIMIT - 4) {
        userResults.push({ skipped: 'subrequest_budget' });
        break;
      }

      const userId = keyName.replace('dekanat_creds:', '');
      try {
        const sUid = String(userId);
        const nowTs = Date.now();
        if (options.reverse && options.round && env.ADAPTIVE_CHECKS==='enabled') {
          const complete=await env.SYSTEM_DB.prepare(`SELECT 1 AS ok FROM grade_success g
            JOIN student_state s ON s.state_key=g.cache_key WHERE g.cache_key=? AND checked>=?
            AND s.payload IS NOT NULL AND coalesce(json_array_length(s.payload,'$.pending'),0)=0`)
            .bind('dekanat_cache:'+sUid,options.round).first();
          if (complete) {
            userResults.push({userId,skipped:'already_checked'});
            continue;
          }
        }
        if (env.RECONNECT_GUARD==='enabled' && await reconnect.paused(env.SYSTEM_DB,sUid)) {
          userResults.push({userId,skipped:'reconnect_required'});
          continue;
        }
        const memLastChecked = memoryDekanatLastChecked.get(sUid) || 0;
        if (!options.force && memLastChecked && (nowTs - memLastChecked) < SKIP_IF_NEWER_MS) {
          userResults.push({ userId, skipped: 'recently_checked_ram', ts: memLastChecked });
          continue;
        }

        const rawCreds = await kv.get(keyName);
        const dec = await decryptDekanatCreds(rawCreds, env);
        if (!dec?.creds) {
          userResults.push({error:rawCreds?'CREDENTIAL_DECODE':'MISSING_CREDENTIALS'});
          continue;
        }
        const { user_name, user_pwd } = dec.creds;
        if (!user_name || !user_pwd) { userResults.push({error:'MISSING_CREDENTIALS'}); continue; }

        // Transparently upgrade legacy plaintext creds to AES-GCM encrypted storage
        if (!dec.wasEncrypted && !checkKvBlocked()) {
          const upgraded = await encryptDekanatCreds(dec.creds, env);
          await globalSafeKvPut(kv, keyName, upgraded);
        }

        // Load cached grades
        const rawCache = await kv.get(`dekanat_cache:${userId}`);
        const cached = rawCache ? JSON.parse(rawCache) : null;

        if (!options.force && currentPlan(cached?.data) && cached.ts && (nowTs - cached.ts) < SKIP_IF_NEWER_MS) {
          memoryDekanatLastChecked.set(sUid, cached.ts);
          userResults.push({ userId, user_name, skipped: 'recently_synced', ts: cached.ts });
          continue;
        }

        const startedAt=Date.now();
        let freshData;
        const diagnostic = {};
        try {
          freshData = await fetchDekanatGrades(user_name, user_pwd, {
            cachedData: currentPlan(cached?.data) ? cached.data : null,
            subreqCounter, diagnostic
          });
        } catch (fetchErr) {
          const reason = fetchErr.message==='STUDY_PLAN_UNAVAILABLE' ? diagnostic.planError || fetchErr.message : fetchErr.message;
          const known = system.failureCode({error:reason});
          const category = ({TimeoutError:'TIMEOUT',AbortError:'TIMEOUT',TypeError:'TYPE',
            ReferenceError:'REFERENCE',SyntaxError:'PARSE'})[fetchErr.name] || 'OTHER';
          const error = known!=='OTHER' ? known : (diagnostic.stage || 'INIT')+'_'+category;
          if (env.RECONNECT_GUARD==='enabled' && fetchErr.message==='AUTH_INVALID_CREDENTIALS')
            await reconnect.record(env.SYSTEM_DB,sUid,options.round,true);
          userResults.push({ userId, user_name, error });
          if (env.PORTAL_MONITOR==='enabled' && error==='DEKANAT_MAINTENANCE') break;
          continue;
        }

        const elapsedMs=Math.max(0,Date.now()-startedAt);
        if (env.RECONNECT_GUARD==='enabled' && !freshData.partialFetch)
          await reconnect.record(env.SYSTEM_DB,sUid,options.round,false);
        checkedCount++;
        const sync = await syncGradeNotifications(env, userId, cached, freshData, subreqCounter);
        newGradesTotal += sync.added;
        userResults.push({
          userId,
          user_name,
          elapsedMs,
          hasNewGrades: sync.added > 0,
          deliveredAny: sync.deliveredAny,
          pendingCount: sync.pendingCount,
          stage: diagnostic.failedStage || diagnostic.stage?.toLowerCase(),
          partialFetch: Boolean(freshData.partialFetch),
          totalAbsences: freshData.totalAbsences || 0,
          subjectsCount: (freshData.subjects || []).length
        });

      } catch (userErr) {
        console.warn('[grades] check failed',system.failureCode({error:userErr.message}));
        userResults.push({ userId, error: userErr.message });
      }
    }
  } catch (err) {
    console.error('[cron:dekanat] Fatal error:', err);
    return { ok: false, error: err.message };
  }

  return {
    ok: !checkKvBlocked(),
    kyivHour,
    isNight,
    totalUsers: allKeyNames.length,
    checkedCount,
    newGradesTotal,
    subrequestsUsed: subreqCounter.count,
    users: userResults
  };
}
