import { journalTotals } from './grade-totals.mjs';
import * as reconnect from './reconnect.mjs';
import { googleFetch } from './google.mjs';
import { checkKvBlocked, globalSafeKvPut, globalSafeKvGet, handleKvError } from './kv.mjs';
import { fetchAllFirestoreUsers, normGroup } from './firestore-users.mjs';
import { getTwoWeekRange, getEffectiveGroupSchedule, applyExamSessionOverlay, getOfficialWinterExams, EXAM_SESSION_DEFAULT_END_ISO, isInExamOrWinterBreak, WINTER_BREAK_END_ISO, EXAM_SESSION_START_ISO, isoToDmy, getSuggestionGroups } from './schedule.mjs';
import { memoryScheduleCache, memoryUserCards, memoryDekanatCache, memoryUserLastSaved, memoryUsernameToUid, memoryUinfoKvSaved } from './worker-cache.mjs';
import { currentPlan, fetchDekanatGrades } from './dekanat-client.mjs';
import * as login from './login.mjs';

// In-memory runtime caching to eliminate KV write limits and duplicate notifications
const memoryActiveChats = new Map();
let memoryLastUser = null;
let memoryLastUserTs = 0;
const memoryAcks = new Set();
let memoryAllUsers = null;
let memoryAllUsersTs = 0;
const memoryPrefs = new Map();
let memorySupportGroupId = null;
const memorySupMessages = new Map();

// Deduplication store to prevent any message or update from processing twice
const memoryProcessedEvents = new Map();
function isDuplicateEvent(key, ttlMs = 120000) {
  if (!key) return false;
  const now = Date.now();
  if (memoryProcessedEvents.has(key)) {
    const ts = memoryProcessedEvents.get(key);
    if (now - ts < ttlMs) return true;
  }
  memoryProcessedEvents.set(key, now);
  if (memoryProcessedEvents.size > 1000) {
    const cutoff = now - ttlMs;
    for (const [k, t] of memoryProcessedEvents.entries()) {
      if (t < cutoff) memoryProcessedEvents.delete(k);
    }
  }
  return false;
}

async function storeSupMessage(msgId, targetUserId, env = null) {
  if (!msgId || !targetUserId) return;
  const sMsgId = String(msgId);
  const sUserId = String(targetUserId);
  memorySupMessages.set(sMsgId, sUserId);

  if (env?.PREFS_KV && !checkKvBlocked()) {
    await globalSafeKvPut(env.PREFS_KV, `sup:${sMsgId}`, sUserId, { expirationTtl: 604800 });
  }

  const hasFirestore = !!env?.GOOGLE_SERVICE_ACCOUNT;
  if (hasFirestore) {
    try {
      await googleFetch(env,
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/sup_messages/${sMsgId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fields: {
              userId: { stringValue: sUserId },
              createdAt: { integerValue: String(Date.now()) },
            },
          }),
        }
      );
    } catch {}
  }
}

async function getSupMessage(msgId, env = null) {
  if (!msgId) return null;
  const sMsgId = String(msgId);
  if (memorySupMessages.has(sMsgId)) return memorySupMessages.get(sMsgId);

  if (env?.PREFS_KV && !checkKvBlocked()) {
    try {
      const v = await globalSafeKvGet(env.PREFS_KV, `sup:${sMsgId}`);
      if (v) {
        memorySupMessages.set(sMsgId, v);
        return v;
      }
    } catch {}
  }

  const hasFirestore = !!env?.GOOGLE_SERVICE_ACCOUNT;
  if (hasFirestore) {
    try {
      const res = await googleFetch(env,
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/sup_messages/${sMsgId}`
      );
      if (res.ok) {
        const data = await res.json();
        const uid = data?.fields?.userId?.stringValue;
        if (uid) {
          memorySupMessages.set(sMsgId, uid);
          return uid;
        }
      }
    } catch {}
  }

  return null;
}

async function handleTelegramUpdate(request, env, ctx, { syncGradeNotifications, signedAvatar }) {
    try {
      let update;
      try { update = await request.json(); }
      catch { return new Response("Bad JSON", { status: 400 }); }

      if (update?.update_id && isDuplicateEvent(`upd:${update.update_id}`, 120000)) {
        return new Response("OK");
      }

      const token = env.BOT_TOKEN;
      if (!token) return new Response("Missing BOT_TOKEN", { status: 500 });

    if (update.pre_checkout_query) {
      await fetch(`https://api.telegram.org/bot${token}/answerPreCheckoutQuery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pre_checkout_query_id: update.pre_checkout_query.id,
          ok: true
        })
      });
      return new Response("OK");
    }







    const KV               = env.PREFS_KV ?? null;
    const WORKER_URL       = env.WORKER_URL ?? "";
    const SITE_URL         = env.SITE_URL ?? "https://xmice7.github.io/sitetg/";
    const SUPPORT_GROUP_ID = String(env.SUPPORT_GROUP_ID || "-1004491637172");
    const ADMIN_USER_ID    = String(env.ADMIN_USER_ID || "918235475");

    const KNOWN_SUPPORT_IDS = new Set([
      "-1004491637172",
      "-5380258098",
      "4491637172",
      "5380258098",
    ]);

    const getActiveSupportGroupId = async () => {
      if (memorySupportGroupId) return memorySupportGroupId;
      if (KV) {
        try {
          const stored = await KV.get("active_support_group_id");
          if (stored) {
            memorySupportGroupId = stored;
            return stored;
          }
        } catch {}
      }
      return SUPPORT_GROUP_ID || "-1004491637172";
    };

    const isSupportGroup = (cId) => {
      if (!cId) return false;
      const s = String(cId);
      const base = s.replace(/^-100/, "").replace(/^-/, "");
      if (KNOWN_SUPPORT_IDS.has(s) || KNOWN_SUPPORT_IDS.has(base)) return true;
      if (memorySupportGroupId) {
        const memBase = memorySupportGroupId.replace(/^-100/, "").replace(/^-/, "");
        if (s === memorySupportGroupId || base === memBase) return true;
      }
      if (SUPPORT_GROUP_ID) {
        const supBase = SUPPORT_GROUP_ID.replace(/^-100/, "").replace(/^-/, "");
        if (s === SUPPORT_GROUP_ID || base === supBase) return true;
      }
      return false;
    };

    const safeKvPut = async (key, val, opt) => {
      if (!KV || checkKvBlocked()) return false;
      try {
        await KV.put(key, val, opt);
        return true;
      } catch (e) {
        handleKvError(e, 'put', key);
        return false;
      }
    };

    const safeKvDelete = async (key) => {
      if (!KV || checkKvBlocked()) return false;
      try {
        await KV.delete(key);
        return true;
      } catch (e) {
        handleKvError(e, 'delete', key);
        return false;
      }
    };

    const getActiveChat = async (cId) => {
      if (!cId) return null;
      const s = String(cId);
      const isGroup = s.startsWith("-");
      const base = isGroup ? s.replace(/^-100/, "").replace(/^-/, "") : "";
      if (memoryActiveChats.has(s)) return memoryActiveChats.get(s);
      if (base && memoryActiveChats.has("-" + base)) return memoryActiveChats.get("-" + base);
      if (base && memoryActiveChats.has("-100" + base)) return memoryActiveChats.get("-100" + base);

      if (KV && !checkKvBlocked()) {
        try {
          const v = (
            await globalSafeKvGet(KV, "active_chat:" + s) ||
            (base ? await globalSafeKvGet(KV, "active_chat:-" + base) : null) ||
            (base ? await globalSafeKvGet(KV, "active_chat:-100" + base) : null)
          );
          if (v) {
            memoryActiveChats.set(s, v);
            return v;
          }
        } catch {}
      }
      return null;
    };

    const setActiveChat = async (cId, targetUid) => {
      if (!cId || !targetUid) return;
      const s = String(cId);
      const isGroup = s.startsWith("-");
      const base = isGroup ? s.replace(/^-100/, "").replace(/^-/, "") : "";
      memoryActiveChats.set(s, String(targetUid));
      if (base) {
        memoryActiveChats.set("-" + base, String(targetUid));
        memoryActiveChats.set("-100" + base, String(targetUid));
      }
      await safeKvPut("active_chat:" + s, String(targetUid), { expirationTtl: 86400 });
      if (base) {
        await safeKvPut("active_chat:-" + base, String(targetUid), { expirationTtl: 86400 });
      }
    };

    const deleteActiveChat = async (cId) => {
      if (!cId) return;
      const s = String(cId);
      const isGroup = s.startsWith("-");
      const base = isGroup ? s.replace(/^-100/, "").replace(/^-/, "") : "";
      memoryActiveChats.delete(s);
      if (base) {
        memoryActiveChats.delete("-" + base);
        memoryActiveChats.delete("-100" + base);
      }
      await safeKvDelete("active_chat:" + s);
      if (base) {
        await safeKvDelete("active_chat:-" + base);
        await safeKvDelete("active_chat:-100" + base);
      }
    };

    const escapeHtml = (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");




    const nowKyiv = () => {
      const k = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
      return new Date(Date.UTC(k.getFullYear(), k.getMonth(), k.getDate()));
    };
    const addDays = (d, n) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; };
    const mondayOf = (d) => {
      const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const day = x.getUTCDay();
      x.setUTCDate(x.getUTCDate() - (day === 0 ? 6 : day - 1));
      return x;
    };
    const isoOf = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;

    const UA_DAYS   = ["Неділя","Понеділок","Вівторок","Середа","Четвер","П'ятниця","Субота"];
    const UA_MONTHS = ["січня","лютого","березня","квітня","травня","червня","липня","серпня","вересня","жовтня","листопада","грудня"];
    const dateLabel = (d) => `${UA_DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${UA_MONTHS[d.getUTCMonth()]}`;


    const getWeekParity = (d) => {
      const mon = mondayOf(d);
      const refMon = new Date(Date.UTC(2026, 7, 31));
      const diffWeeks = Math.round((mon.getTime() - refMon.getTime()) / (7 * 86400000));
      return (((diffWeeks % 2) + 2) % 2) === 0 ? "Чисельник" : "Знаменник";
    };





    const LEGACY_GROUP_NAMES = { fep11: "ФЕП-11с", fep12: "ФЕП-12с", fep13: "ФЕП-13с" };
    const LESSON_TYPE_LABELS = { "Л": "Лекція", "Лаб": "Лабораторна", "ПрС": "Практична", "Сем": "Семінар", "Конс": "Консультація", "Екз": "Екзамен", "Зал": "Залік" };
    const TEACHER_RANKS = [["старший викладач", "ст. викл."], ["професор", "проф."], ["доцент", "доц."], ["асистент", "ас."], ["викладач", "викл."]];


    const shortTeacher = (full) => {
      if (!full) return "";
      let s = String(full).trim(), rank = "";
      for (const [long, short] of TEACHER_RANKS) {
        if (s.toLowerCase().startsWith(long)) { rank = short; s = s.slice(long.length).trim(); break; }
        if (s.toLowerCase().startsWith(short)) { rank = short; s = s.slice(short.length).trim(); break; }
      }
      const parts = s.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        const initials = parts.slice(1).map(p => p.includes(".") ? p.toUpperCase() : (p[0].toUpperCase() + ".")).join("");
        s = parts[0] + " " + initials;
      }
      return (rank ? rank + " " : "") + s;
    };


    const normalizeSchedule = (raw) => {
      const byDate = {}, engSet = new Set();
      let hasSubgroups = false, totalLessons = 0;
      for (const day of (raw && raw.days) || []) {
        const [dd, mm, yyyy] = day.date.split(".");
        const list = [];
        for (const slot of day.slots || []) {
          for (const l of slot.lessons || []) {
            const isCollective = /збірна/i.test(l.groupInfo || "");
            const isEng = isCollective && /іноземн|англійськ/i.test(l.subject || "");
            if (isEng && l.teacher) engSet.add(l.teacher);
            if (l.subgroup) hasSubgroups = true;
            list.push({
              start: slot.start, end: slot.end,
              title: l.subject || "", type: l.type || "", typeLabel: LESSON_TYPE_LABELS[l.type] || l.type || "",
              teacherFull: l.teacher || "", teacher: shortTeacher(l.teacher),
              room: (l.room || "").trim(), group: l.subgroup || null,
              potik: /потік/i.test(l.groupInfo || ""), isCollective, isEng,
            });
          }
        }
        totalLessons += list.length;
        byDate[`${yyyy}-${mm}-${dd}`] = list;
      }
      return { byDate, engTeachers: [...engSet], hasSubgroups, totalLessons, examSession: raw?.examSession || null };
    };


    const loadGroupSchedule = async (group) => {
      const key = `sched_v2:${group}`;
      const fallbackKey = `sched_fallback_v2:${group}`;
      const range = getTwoWeekRange();
      const memKey = `sched_cache_v2:${group}:${range.sdate}_${range.edate}`;

      // 1. Instant RAM Cache check (0ms)
      if (memoryScheduleCache.has(memKey)) {
        const mem = memoryScheduleCache.get(memKey);
        if (mem && (Date.now() - (mem.ts || 0) < 900000)) {
          if (!mem.normalized && mem.schedule) {
            mem.normalized = normalizeSchedule(mem.schedule);
          }
          if (mem.normalized) return mem.normalized;
        }
      }

      if (KV) {
        try {
          const c = await KV.get(key);
          if (c) {
            const parsed = JSON.parse(c);
            if (parsed?.examSession) {
              memoryScheduleCache.set(memKey, { ts: Date.now(), normalized: parsed });
              return parsed;
            }
          }
        } catch {}
      }

      try {
        const raw = await getEffectiveGroupSchedule(group, range);
        if (raw && Array.isArray(raw.days) && (raw.days.length > 0 || !raw.notPublished)) {
          const info = normalizeSchedule(raw);
          memoryScheduleCache.set(memKey, { ts: Date.now(), schedule: raw, normalized: info });
          if (KV && !checkKvBlocked()) {
            const isBuiltInExam = Boolean(raw.examSession?.active && raw.examSession?.hasOfficialExams);
            const mem = memoryScheduleCache.get(fallbackKey);
            const lastKv = mem?.lastKv || 0;
            if (!isBuiltInExam && Date.now() - lastKv > 24 * 3600 * 1000) {
              const entryObj = { ts: Date.now(), schedule: raw, lastKv: Date.now() };
              memoryScheduleCache.set(fallbackKey, entryObj);
              const saveTask = safeKvPut(fallbackKey, JSON.stringify({ ts: Date.now(), schedule: raw }), { expirationTtl: 1209600 });
              if (ctx?.waitUntil) ctx.waitUntil(saveTask); else await saveTask.catch(() => {});
            }
          }
          return info;
        }
      } catch (e) {
        console.warn('Bot dekanat fetch failed, checking fallback:', e.message);
      }

      if (KV) {
        try {
          const fb = await KV.get(fallbackKey);
          if (fb) {
            const parsed = JSON.parse(fb);
            if (parsed?.schedule) {
              const overlaid = applyExamSessionOverlay(parsed.schedule, group, range);
              const info = normalizeSchedule(overlaid);
              memoryScheduleCache.set(memKey, { ts: Date.now(), schedule: overlaid, normalized: info });
              return info;
            }
          }
        } catch {}
      }
      throw new Error("bad schedule");
    };





    const kvKey  = (uid) => `u:${uid}`;

    const getPrefs = async (uid) => {
      if (!uid) return null;
      const sUid = String(uid);
      if (memoryPrefs.has(sUid)) {
        const mem = memoryPrefs.get(sUid);
        if (mem && (Date.now() - (mem.ts || 0) < 600000)) {
          return mem.p;
        }
      }
      let p = null;
      if (KV) {
        try {
          const raw = await KV.get(kvKey(uid));
          if (raw) p = JSON.parse(raw);
        } catch {}
      }
      if (!p && env.GOOGLE_SERVICE_ACCOUNT && uid) {
        try {
          const url = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uid}`;
          const res = await googleFetch(env,url, { signal: AbortSignal.timeout(2500) });
          if (res.ok) {
            const data = await res.json();
            const f = data.fields || {};
            const grp = f.group?.stringValue || "";
            if (grp) {
              p = { group: grp, subgroup: "all", eng: "all", step: "done" };
            }
          }
        } catch {}
      }
      if (p && LEGACY_GROUP_NAMES[p.group]) p.group = LEGACY_GROUP_NAMES[p.group];
      memoryPrefs.set(sUid, { ts: Date.now(), p });
      return p;
    };

    const setPrefs = async (uid, data) => {
      if (!uid) return;
      const sUid = String(uid);
      memoryPrefs.set(sUid, { ts: Date.now(), p: data });
      await safeKvPut(kvKey(uid), JSON.stringify(data));
      if (data?.group && env.GOOGLE_SERVICE_ACCOUNT) {
        let uCard = memoryUserCards.get(sUid);
        const fields = { group: { stringValue: data.group } };
        const mask = ["group"];
        if (uCard?.name && uCard.name !== "Користувач" && uCard.name !== "Студент") {
          fields.name = { stringValue: uCard.name };
          fields.full_name = { stringValue: uCard.name };
          mask.push("name", "full_name");
        }
        if (uCard?.username) {
          const rawU = uCard.username.replace(/^@/, "");
          fields.username = { stringValue: rawU };
          fields.display_name = { stringValue: uCard.name ? `${uCard.name} (@${rawU})` : `@${rawU}` };
          mask.push("username", "display_name");
        }
        const maskStr = mask.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
        const firestoreUrl = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${sUid}?${maskStr}`;
        await googleFetch(env,firestoreUrl, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ fields }),
          signal: AbortSignal.timeout(3000)
        }).catch(() => {});
      }
    };

    const broadcastToAll = async (messageText) => {
      const result = { total: 0, sent: 0, failed: 0 };
      const users = await getAllUsers();
      if (!users || !users.length) return result;

      for (const u of users) {
        if (!u.id) continue;
        result.total++;
        const r = await api("sendMessage", {
          chat_id: u.id,
          text: messageText,
        });
        if (r?.ok) result.sent++; else result.failed++;
        await new Promise(r => setTimeout(r, 40));
      }
      return result;
    };


    const getInfoFor = async (uid, prefs) => {
      const info = await loadGroupSchedule(prefs.group);
      if (info.engTeachers.length > 0 && prefs.eng && prefs.eng !== "all" && !info.engTeachers.includes(prefs.eng)) {
        const match = info.engTeachers.find(t => t.includes(prefs.eng));
        prefs.eng = match || "all";
        await setPrefs(uid, prefs);
      }
      return info;
    };





    const esc = (s) => String(s ?? "").replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, "\\$&");

    const subLabel = (s) => s === "1" ? "Підгрупа 1" : s === "2" ? "Підгрупа 2" : "Всі";
    const engLabel = (e) => (!e || e === "all") ? "Всі" : shortTeacher(e);
    const typeEmoji = (type) => ({ "Л": "📖", "Лаб": "🔬", "ПрС": "✏️", "Екз": "🎓", "Конс": "💬" })[type] || "📚";

    const filterLessons = (lessons, prefs) => lessons.filter(l => {
      if (prefs.subgroup && prefs.subgroup !== "all" && l.group && String(l.group) !== String(prefs.subgroup)) return false;
      if (l.isEng && prefs.eng && prefs.eng !== "all" && l.teacherFull !== prefs.eng) return false;
      return true;
    });

    const getLastExamIsoForInfo = (info, groupName) => {
      if (info?.examSession?.lastExamDate) return info.examSession.lastExamDate;
      const official = getOfficialWinterExams(groupName);
      if (official.length) return official[official.length - 1].isoDate;
      return EXAM_SESSION_DEFAULT_END_ISO;
    };

    const getNextExamAfter = (isoDate, info, groupName) => {
      const list = info?.examSession?.allExams?.length ? info.examSession.allExams : getOfficialWinterExams(groupName);
      return list.find(ex => ex.isoDate > isoDate) || null;
    };

    const formatIsoDateHuman = (isoDate) => {
      const [y, m, d] = isoDate.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      return `${UA_DAYS[dt.getUTCDay()]}, ${d} ${UA_MONTHS[m - 1]}`;
    };

    const formatOneDayBlock = (d, info, prefs, compactEmpty = false) => {
      const dIso = isoOf(d);
      const lessons = filterLessons(info.byDate[dIso] || [], prefs);
      const inBreak = isInExamOrWinterBreak(dIso);
      const lastExamIso = getLastExamIsoForInfo(info, prefs?.group);
      const isVacation = inBreak && dIso > lastExamIso;
      const isExamSession = inBreak && dIso <= lastExamIso;
      const header = inBreak
        ? `*${esc(dateLabel(d))}* · _${isVacation ? "Канікули" : "Екзаменаційна сесія"}_`
        : `*${esc(dateLabel(d))}* · _${esc(getWeekParity(d))}_`;

      if (!lessons.length) {
        if (isVacation) {
          return compactEmpty
            ? `${header}\n❄️ _Зимові канікули до 8 лютого_`
            : `${header}\n\n❄️ *Зимові канікули\\!*\n_Усі іспити складено\\. Відпочивай — 2\\-й семестр розпочнеться 8 лютого\\._`;
        }
        if (isExamSession) {
          if (compactEmpty) {
            return `${header}\n📚 _Іспитів немає — підготовка до сесії_`;
          }
          const nextEx = getNextExamAfter(dIso, info, prefs?.group);
          let msg = `${header}\n\n📚 _У цей день іспитів немає — час на підготовку\\._`;
          if (nextEx) {
            msg += `\n\n⏭ *Наступний іспит:*\n` +
              `🗓 *${esc(formatIsoDateHuman(nextEx.isoDate))}* о *${esc(nextEx.start)}*\n` +
              `🎓 *${esc(nextEx.subject)}*\n` +
              (nextEx.room ? `🏛 ${esc(nextEx.room)}\n` : "") +
              (nextEx.teacher ? `👤 ${esc(nextEx.teacher)}` : "");
          }
          return msg.trim();
        }
        return `${header}\n\n_Пар немає_ 🎉`;
      }

      const slots = new Map();
      for (const l of lessons) { if (!slots.has(l.start)) slots.set(l.start, []); slots.get(l.start).push(l); }

      let out = header + "\n";
      for (const [, items] of [...slots.entries()].sort()) {
        out += `\n🕐 *${esc(items[0].start)}* — ${esc(items[0].end)}\n`;
        for (const l of items) {
          out += `${typeEmoji(l.type)} *${esc(l.title)}*${l.typeLabel ? ` _${esc(l.typeLabel)}_` : ""}\n`;
          const tags = [];
          if (l.group) tags.push(`Підгр\\. ${l.group}`);
          if (l.potik) tags.push("Потік");
          if (l.isCollective && !(l.isEng && prefs.eng && prefs.eng !== "all")) tags.push("Збірна група");
          if (tags.length) out += `   ┣ 👥 _${tags.join(", ")}_\n`;
          if (l.room)    out += `   ┣ 🏛 ${esc(l.room)}\n`;
          if (l.teacher) out += `   ┗ 👤 ${esc(l.teacher)}\n`;
        }
      }
      return out.trim();
    };

    const formatDay = (d, info, prefs) => {
      const dIso = isoOf(d);
      const dow = d.getUTCDay();
      const has = (info.byDate[dIso] || []).length > 0;
      if (isInExamOrWinterBreak(dIso)) {
        return formatOneDayBlock(d, info, prefs, false);
      }
      if ((dow === 0 || dow === 6) && !has) return `*${esc(dateLabel(d))}* · _${esc(getWeekParity(d))}_\n\n🏖 _Вихідний\\! Відпочивай\\._`;
      return formatOneDayBlock(d, info, prefs, false);
    };

    const formatWeek = (mon, info, prefs) => {
      const monIso = isoOf(mon);
      const sunIso = isoOf(addDays(mon, 6));
      const lastExamIso = getLastExamIsoForInfo(info, prefs?.group);
      const weekInBreak = monIso <= WINTER_BREAK_END_ISO && sunIso >= EXAM_SESSION_START_ISO;
      const wholeWeekVacation = monIso > lastExamIso && sunIso <= WINTER_BREAK_END_ISO;

      let out = `🗓 *Тиждень з ${esc(mon.getUTCDate() + " " + UA_MONTHS[mon.getUTCMonth()])} · ${weekInBreak ? (wholeWeekVacation ? "Зимові канікули" : "Екзаменаційна сесія") : esc(getWeekParity(mon))}*\n`;
      out += `_Група: ${esc(prefs.group)} · Підгр\\.: ${esc(subLabel(prefs.subgroup))} · Англ\\.: ${esc(engLabel(prefs.eng))}_\n`;
      out += "─".repeat(20) + "\n\n";

      if (wholeWeekVacation) {
        out += `❄️ *Зимові канікули\\!*\n` +
          `Усі іспити зимової сесії позаду 🎉\n` +
          `Відпочивай та набирайся сил — *2\\-й семестр розпочнеться 8 лютого*\\.`;
        return out.trim();
      }

      if (info.totalLessons === 0 && !weekInBreak) {
        out += `📭 _Деканат ще не опублікував розклад цієї групи на ці два тижні_\n\n`;
      }
      for (let i = 0; i < 7; i++) {
        const day = addDays(mon, i);
        if (i >= 5 && !(info.byDate[isoOf(day)] || []).length) continue;
        out += formatOneDayBlock(day, info, prefs, true) + "\n\n";
      }
      out = out.trim();
      return out.length > 3900 ? out.slice(0, 3900) + "\n\n_…розклад задовгий, решту дивись на сайті_" : out;
    };

    const formatExams = (todayDate, info, prefs) => {
      const todayIso = isoOf(todayDate);
      const exams = info?.examSession?.allExams?.length ? info.examSession.allExams : getOfficialWinterExams(prefs?.group);
      let out = `🎓 *Розклад зимової сесії 2026/2027*\n` +
        `_Група: ${esc(prefs.group)}_\n` +
        `─`.repeat(22) + `\n\n`;

      if (!exams.length) {
        out += `📭 _Для групи ${esc(prefs.group)} іспитів у списку бакалаврату факультету електроніки не знайдено\\._\n` +
          `_2\\-й семестр розпочнеться 8 лютого\\._`;
        return out;
      }

      let passedCount = 0;
      for (let i = 0; i < exams.length; i++) {
        const ex = exams[i];
        const isPast = ex.isoDate < todayIso;
        const isTodayEx = ex.isoDate === todayIso;
        if (isPast) passedCount++;
        const statusIcon = isTodayEx ? "🔥 *СЬОГОДНІ* · " : (isPast ? "✅ " : "📌 ");
        out += `${statusIcon}*${i + 1}\\. ${esc(formatIsoDateHuman(ex.isoDate))}* · *${esc(ex.start)}*\n`;
        out += `   🎓 *${esc(ex.subject)}*\n`;
        if (ex.room) out += `   ┣ 🏛 ${esc(ex.room)}\n`;
        if (ex.teacher) out += `   ┗ 👤 ${esc(ex.teacher)}\n\n`;
      }

      const lastExamIso = exams[exams.length - 1].isoDate;
      if (todayIso > lastExamIso && todayIso <= WINTER_BREAK_END_ISO) {
        out += `❄️ *Усі іспити складено\\!* Канікули тривають до *7 лютого*, початок 2\\-го семестру — *8 лютого*\\.`;
      } else {
        out += `❄️ _Після останнього іспиту \\(${esc(isoToDmy(lastExamIso))}\\) починаються канікули до 8 лютого \\(старт 2\\-го семестру\\)\\._`;
      }
      return out.trim();
    };

    const formatNow = (todayDate, info, prefs) => {
      const kyivStr = new Date().toLocaleString("en-US", { timeZone: "Europe/Kyiv" });
      const nowKyivDt = new Date(kyivStr);
      const nowMinutes = nowKyivDt.getHours() * 60 + nowKyivDt.getMinutes();
      const nowTimeStr = `${String(nowKyivDt.getHours()).padStart(2, "0")}:${String(nowKyivDt.getMinutes()).padStart(2, "0")}`;

      const toMins = (timeStr) => {
        if (!timeStr) return 0;
        const [h, m] = timeStr.split(":").map(Number);
        return h * 60 + m;
      };

      const todayIso = isoOf(todayDate);
      const allLessons = filterLessons(info.byDate[todayIso] || [], prefs);
      allLessons.sort((a, b) => toMins(a.start) - toMins(b.start));

      const uniqueLessons = [];
      const seen = new Set();
      for (const l of allLessons) {
        const k = `${l.start}-${l.title}`;
        if (!seen.has(k)) {
          seen.add(k);
          uniqueLessons.push(l);
        }
      }

      const header = `⚡️ *Розклад у реальному часі*\n` +
        `_Група: ${esc(prefs.group)} · Час: ${esc(nowTimeStr)} \\(Київ\\)_\n` +
        `─`.repeat(22) + `\n\n`;

      if (!uniqueLessons.length) {
        if (isInExamOrWinterBreak(todayIso)) {
          const lastExamIso = getLastExamIsoForInfo(info, prefs?.group);
          if (todayIso > lastExamIso) {
            return header + `❄️ *Зараз зимові канікули\\!*\nУсі іспити позаду 🎉 Навчання у 2\\-му семестрі розпочнеться *8 лютого*\\.`;
          }
          const nextEx = getNextExamAfter(todayIso, info, prefs?.group);
          let out = header + `📚 *Сьогодні іспитів немає\\!*\nТриває екзаменаційна сесія — час на підготовку\\.`;
          if (nextEx) {
            out += `\n\n⏭ *Наступний іспит:*\n` +
              `🗓 *${esc(formatIsoDateHuman(nextEx.isoDate))}* о *${esc(nextEx.start)}*\n` +
              `🎓 *${esc(nextEx.subject)}*\n` +
              (nextEx.room ? `🏛 ${esc(nextEx.room)}\n` : "") +
              (nextEx.teacher ? `👤 ${esc(nextEx.teacher)}` : "");
          }
          return out.trim();
        }
        const dow = todayDate.getUTCDay();
        if (dow === 0 || dow === 6) {
          return header + `🏖 *Сьогодні вихідний\\!*\nЗанять немає, насолоджуйтесь відпочинком 🎉`;
        }
        return header + `🎉 *Сьогодні занять немає\\!*\nВільний день, можна відпочити або зайнятися своїми справами 😊`;
      }

      let currentLesson = null;
      let nextLesson = null;

      for (let i = 0; i < uniqueLessons.length; i++) {
        const l = uniqueLessons[i];
        const s = toMins(l.start);
        const e = toMins(l.end);

        if (nowMinutes >= s && nowMinutes <= e) {
          currentLesson = l;
          nextLesson = uniqueLessons[i + 1] || null;
          break;
        } else if (nowMinutes < s) {
          nextLesson = l;
          break;
        }
      }

      if (currentLesson) {
        const isEx = currentLesson.type === "Екз";
        const leftMins = toMins(currentLesson.end) - nowMinutes;
        let out = header;
        out += isEx ? `🟢 *ЗАРАЗ ТРИВАЄ ІСПИТ:*\n` : `🟢 *ЗАРАЗ ТРИВАЄ ПАРА:*\n`;
        out += `${typeEmoji(currentLesson.type)} *${esc(currentLesson.title)}*${currentLesson.typeLabel ? ` _\\(${esc(currentLesson.typeLabel)}\\)_` : ""}\n`;
        out += `🕐 Час: *${esc(currentLesson.start)} — ${esc(currentLesson.end)}*\n`;
        if (currentLesson.room) out += `🏛 Аудиторія: *${esc(currentLesson.room)}*\n`;
        if (currentLesson.teacher) out += `👨‍🏫 Викладач: *${esc(currentLesson.teacher)}*\n`;
        out += `⏳ Залишилось: *${leftMins} хв\\.*\n\n`;

        if (nextLesson) {
          out += `🔜 *Наступне заняття \\(${esc(nextLesson.start)} — ${esc(nextLesson.end)}\\):*\n`;
          out += `${typeEmoji(nextLesson.type)} *${esc(nextLesson.title)}*${nextLesson.typeLabel ? ` _\\(${esc(nextLesson.typeLabel)}\\)_` : ""}\n`;
          if (nextLesson.room) out += `🏛 ${esc(nextLesson.room)} `;
          if (nextLesson.teacher) out += `· 👤 ${esc(nextLesson.teacher)}`;
          out += `\n`;
        } else {
          out += isEx ? `🍀 *Успішного складання іспиту\\!*` : `🎉 *Це остання пара на сьогодні\\!*`;
        }
        return out.trim();
      }

      if (nextLesson) {
        const isEx = nextLesson.type === "Екз";
        const untilMins = toMins(nextLesson.start) - nowMinutes;
        let out = header;
        if (nowMinutes < toMins(uniqueLessons[0].start)) {
          out += isEx ? `🎓 *Сьогодні іспит\\!*\n` : `🌅 *Пари ще не почалися\\!*\n`;
          out += `⏳ До початку: *${untilMins} хв\\.*\n\n`;
        } else {
          out += `☕️ *Зараз перерва\\!*\n`;
          out += `⏳ До початку: *${untilMins} хв\\.*\n\n`;
        }
        out += `🔜 *${isEx ? "Іспит" : "Найближча пара"} \\(${esc(nextLesson.start)} — ${esc(nextLesson.end)}\\):*\n`;
        out += `${typeEmoji(nextLesson.type)} *${esc(nextLesson.title)}*${nextLesson.typeLabel ? ` _\\(${esc(nextLesson.typeLabel)}\\)_` : ""}\n`;
        if (nextLesson.room) out += `🏛 Аудиторія: *${esc(nextLesson.room)}*\n`;
        if (nextLesson.teacher) out += `👨‍🏫 Викладач: *${esc(nextLesson.teacher)}*\n`;
        return out.trim();
      }

      const tomorrowIso = isoOf(addDays(todayDate, 1));
      const tomorrowLessons = filterLessons(info.byDate[tomorrowIso] || [], prefs);
      tomorrowLessons.sort((a, b) => toMins(a.start) - toMins(b.start));

      let out = header;
      const hadExamToday = uniqueLessons.some(l => l.type === "Екз");
      out += hadExamToday
        ? `🎉 *Сьогоднішній іспит завершено\\!*\nМожна перепочити та набиратися сил 🛋\n\n`
        : `🎉 *На сьогодні всі пари закінчилися\\!*\nМожна відпочивати та набиратися сил 🛋\n\n`;

      if (tomorrowLessons.length) {
        const first = tomorrowLessons[0];
        const roomTxt = first.room ? (/^(ауд|к\.к\.)/i.test(first.room) ? first.room : `ауд. ${first.room}`) : "";
        out += `📅 *${first.type === "Екз" ? "Іспит завтра" : "Перша пара завтра"} \\(${esc(first.start)}\\):*\n`;
        out += `${typeEmoji(first.type)} *${esc(first.title)}*${roomTxt ? ` \\(${esc(roomTxt)}\\)` : ""}`;
      }
      return out.trim();
    };

    const formatGrades = (gradesData, prefs) => {
      gradesData = journalTotals(gradesData);
      const student = gradesData?.studentName || "Студент";
      const group = gradesData?.group || prefs?.group || "";
      const avg = gradesData?.average || "0";
      const subjects = gradesData?.subjects || [];

      let out = `📊 *Журнал оцінок \\(Деканат ЛНУ\\)*\n\n`;
      out += `👤 *Студент:* *${esc(student)}*\n`;
      if (group) out += `🎓 *Група:* *${esc(group)}*\n`;
      out += `📈 *Середній бал:* *${esc(avg)} / 100*\n\n`;
      out += `─`.repeat(22) + `\n\n`;

      if (!subjects.length) {
        out += `📭 _Оцінок у поточному семестрі ще немає або журнал порожній\\._`;
        return out;
      }

      for (const s of subjects) {
        const ectsStr = s.ects ? ` \\(${esc(s.ects)}\\)` : "";
        const balEmoji = s.total >= 90 ? "🟢" : s.total >= 71 ? "🟡" : s.total >= 51 ? "🟠" : s.total > 0 ? "🔴" : "⚪️";
        out += `${balEmoji} *${esc(s.subject)}*\n`;
        out += `   ┣ Бал: *${esc(String(s.total))}* / 100${ectsStr}\n`;
        if (s.teacher) out += `   ┣ 👨‍🏫 _${esc(shortTeacher(s.teacher))}_\n`;
        if (s.grades && s.grades.length > 0) {
          const recentGrades = s.grades.slice(-3).map(g => `${esc(g.category)}: ${esc(String(g.value))}`).join(", ");
          out += `   ┗ Останні: _${recentGrades}_\n`;
        } else {
          out += `   ┗ Оцінок ще немає\n`;
        }
      }

      out += `\n_💡 Нові оцінки надсилаються автоматично миттєвими сповіщеннями\\!_`;
      return out;
    };

    const loadUserGrades = async (userId, prefs, force = false) => {
      if (env.RECONNECT_GUARD==='enabled' && await reconnect.paused(env.SYSTEM_DB,userId)) return null;
      let creds = null;
      if (KV) {
        try {
          const raw = await KV.get(`dekanat_creds:${userId}`);
          if (raw) creds = JSON.parse(raw);
        } catch {}
      }

      const cacheKey = `dekanat_cache:${userId}`;
      let gradesData = null;
      let rawCache = null;

      if (creds && creds.user_name && creds.user_pwd) {
        const mem = memoryDekanatCache.get(String(userId));
        if (!KV?.isStudentKey && !force && currentPlan(mem?.data) && (Date.now() - (mem.ts || 0) < 15 * 60 * 1000)) {
          gradesData = mem.data;
        }

        if (!gradesData && KV && (KV.isStudentKey || !checkKvBlocked())) {
          try {
            rawCache = await KV.get(cacheKey);
            if (rawCache) {
              const c = JSON.parse(rawCache);
              if (!force && currentPlan(c?.data) && (Date.now() - (c.ts || 0) < 15 * 60 * 1000)) {
                gradesData = c.data;
                memoryDekanatCache.set(String(userId), c);
              }
            }
          } catch (err) { if (KV.isStudentKey) throw err; }
        }

        if (!gradesData) {
          try {
            const previous = rawCache ? JSON.parse(rawCache) : (KV?.isStudentKey ? null : mem);
            const subreqCounter = { count: 0 };
            gradesData = await fetchDekanatGrades(creds.user_name, creds.user_pwd, {
              subreqCounter, cachedData: previous?.data, refreshPlan: force
            });
            await syncGradeNotifications(env, userId, previous, gradesData, subreqCounter);
          } catch (err) {
            if (KV) {
              try {
                const rawCache = await KV.get(cacheKey);
                if (rawCache) {
                  const c = JSON.parse(rawCache);
                  if (currentPlan(c?.data)) gradesData = c.data;
                }
              } catch {}
            }
          }
        }
      }

      if (!gradesData && KV) {
        try {
          const rawCache = await KV.get(cacheKey);
          if (rawCache) {
            const c = JSON.parse(rawCache);
            if (currentPlan(c?.data)) gradesData = c.data;
          }
        } catch {}
      }

      return gradesData;
    };

    const NO_DEKANAT_CREDS_TEXT =
      `📊 *Мої бали з Деканату ЛНУ*\n\n` +
      `Ви можете переглядати свої поточні бали прямо в боті та отримувати *миттєві сповіщення*, щойно викладач ставить нову оцінку\\!\n\n` +
      `🔑 Для цього увійдіть зі своїм студентським логіном \\(прізвище та № залікової книжки\\) у нашому додатку:\n` +
      `Розділ *«Корисне»* ➡️ *«Мої бали»* 👇`;

    const SCHEDULE_ERROR = "😕 Не вдалося завантажити розклад з деканату\\. Спробуй трохи пізніше\\.";



    const api = async (method, body) => {
      const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      try {
        const json = await r.json();
        if (!json.ok) console.error("Telegram API error:", method, json);
        return json;
      } catch { return null; }
    };

    const send = (chatId, text, reply_markup) =>
      api("sendMessage", {
        chat_id: chatId,
        text,
        parse_mode: "MarkdownV2",
        ...(reply_markup ? { reply_markup } : {}),
      });

    const edit = (chatId, msgId, text, reply_markup) =>
      api("editMessageText", {
        chat_id: chatId,
        message_id: msgId,
        text,
        parse_mode: "MarkdownV2",
        ...(reply_markup ? { reply_markup } : {}),
      });

const sendPlain = (chatId, text, reply_markup) =>
  api("sendMessage", {
    chat_id: chatId,
    text,
    ...(reply_markup ? { reply_markup } : {}),
  });

const editPlain = (chatId, msgId, text, reply_markup) =>
  api("editMessageText", {
    chat_id: chatId,
    message_id: msgId,
    text,
    ...(reply_markup ? { reply_markup } : {}),
  });

    const answer = (id, text = "") => api("answerCallbackQuery", text ? { callback_query_id: id, text } : { callback_query_id: id });







    const saveUserToFirebase = async (from, explicitGroup = null) => {
      if (!from?.id) return;
      const uidStr = String(from.id);
      const hasFirestore = !!env.GOOGLE_SERVICE_ACCOUNT;

      // Throttling: only send HTTP PATCH to Firebase at most once every 15 mins per user, unless group explicitly changed
      const lastSaved = memoryUserLastSaved.get(uidStr) || 0;
      if (!explicitGroup && (Date.now() - lastSaved < 15 * 60 * 1000)) {
        return;
      }
      memoryUserLastSaved.set(uidStr, Date.now());

      try {
        const photo_url = await signedAvatar(uidStr,env);
        let userGroup = explicitGroup;
        if (!userGroup) {
          const p = await getPrefs(from.id);
          if (p?.group) userGroup = p.group;
        }
        if (userGroup && LEGACY_GROUP_NAMES[userGroup]) {
          userGroup = LEGACY_GROUP_NAMES[userGroup];
        }

        const now = String(Date.now());
        const uFirstName = from.first_name ?? "";
        const uLastName = from.last_name ?? "";
        const uUsername = (from.username ?? "").replace(/^@/, "");
        const uFullName = [uFirstName, uLastName].filter(Boolean).join(" ") || (uUsername ? `@${uUsername}` : "Користувач");
        const uDisplayName = uUsername
          ? (uFullName && uFullName !== `@${uUsername}` ? `${uFullName} (@${uUsername})` : `@${uUsername}`)
          : uFullName;

        const fields = {
          id:            { stringValue: uidStr },
          first_name:    { stringValue: uFirstName },
          last_name:     { stringValue: uLastName },
          username:      { stringValue: uUsername },
          name:          { stringValue: uFullName },
          full_name:     { stringValue: uFullName },
          display_name:  { stringValue: uDisplayName },
          photo_url:     { stringValue: photo_url },
          last_seen:     { integerValue: now },
          last_seen_bot: { integerValue: now },
        };

        const updateMaskFields = [
          "id", "first_name", "last_name", "username",
          "name", "full_name", "display_name",
          "photo_url", "last_seen", "last_seen_bot"
        ];

        if (userGroup) {
          fields.group = { stringValue: userGroup };
          updateMaskFields.push("group");
        }

        if (hasFirestore) {
          const maskParams = updateMaskFields.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
          const firestoreUrl =
            `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uidStr}` +
            `?${maskParams}`;

          const res = await googleFetch(env,firestoreUrl, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ fields }),
            signal: AbortSignal.timeout(5000)
          });

          if (!res.ok) {
            const errText = await res.text();
            console.error(`Firebase saveUser HTTP ${res.status}:`, errText);
          }
        }

        const uName = uFullName || "Студент";
        const uUser = uUsername || "";
        const uGroup = userGroup || "";

        if (uUser) {
          memoryUsernameToUid.set(uUser.toLowerCase(), uidStr);
        }
        memoryUserCards.set(uidStr, { id: uidStr, name: uName, username: uUser, group: uGroup, ts: Date.now() });

        const lastUinfoKv = memoryUinfoKvSaved.get(uidStr) || 0;
        if (KV && !checkKvBlocked() && (explicitGroup || Date.now() - lastUinfoKv > 24 * 3600 * 1000)) {
          try {
            await safeKvPut("uinfo:" + uidStr, JSON.stringify({ id: uidStr, name: uName, username: uUser, group: uGroup }), { expirationTtl: 86400 * 30 });
            memoryUinfoKvSaved.set(uidStr, Date.now());
          } catch {}
        }
      } catch (e) {
        console.error("Firebase saveUser error:", e);
      }
    };

    const getAllUsers = async () => {
      if (memoryAllUsers && (Date.now() - memoryAllUsersTs < 3600000)) {
        return memoryAllUsers;
      }

      if (KV && !checkKvBlocked()) {
        try {
          const raw = await globalSafeKvGet(KV, "all_cached_users");
          if (raw) {
            const list = JSON.parse(raw);
            if (Array.isArray(list) && list.length > 0) {
              memoryAllUsers = list;
              memoryAllUsersTs = Date.now();
              return list;
            }
          }
        } catch {}
      }

      const hasFirestore = !!env.GOOGLE_SERVICE_ACCOUNT;
      if (hasFirestore) {
        try {
          const docs = await fetchAllFirestoreUsers(env);
          if (docs.length > 0) {
            const users = docs.map(doc => {
              const f = doc.fields || {};
              const id = f.id?.stringValue || doc.name.split("/").pop();
              const fn = f.first_name?.stringValue || "";
              const ln = f.last_name?.stringValue || "";
              const uname = (f.username?.stringValue || "").replace(/^@/, "");
              const grp = f.group?.stringValue || "";
              const name = f.name?.stringValue || f.full_name?.stringValue || [fn, ln].filter(Boolean).join(" ") || (uname ? `@${uname}` : "Студент");
              const displayName = f.display_name?.stringValue || (uname ? (name && name !== `@${uname}` ? `${name} (@${uname})` : `@${uname}`) : name);
              return { id: String(id), name, display_name: displayName, first_name: fn, last_name: ln, username: uname, group: grp };
            });

            if (users.length > 0) {
              memoryAllUsers = users;
              memoryAllUsersTs = Date.now();
              await safeKvPut("all_cached_users", JSON.stringify(users), { expirationTtl: 3600 });
              return users;
            }
          }
        } catch (e) {
          console.error("getAllUsers Firestore fetch error:", e);
        }
      }

      // KV scan fallback if Firestore returns empty or errors
      if (KV && !checkKvBlocked()) {
        try {
          const fallbackUsers = [];
          const page = await KV.list({ prefix: "u:", limit: 100 });
          for (const k of page.keys) {
            const uid = k.name.slice(2);
            if (uid) {
              let uname = "", fn = "", ln = "", grp = "";
              const raw = await globalSafeKvGet(KV, k.name);
              if (raw) {
                try { const p = JSON.parse(raw); grp = p?.group || ""; } catch {}
              }
              const rawInfo = await globalSafeKvGet(KV, "uinfo:" + uid);
              if (rawInfo) {
                try {
                  const inf = JSON.parse(rawInfo);
                  uname = inf.username || "";
                  fn = inf.name || "";
                  if (!grp) grp = inf.group || "";
                } catch {}
              }
              const name = fn || uname || "Студент";
              fallbackUsers.push({ id: String(uid), name, first_name: fn, last_name: ln, username: uname, group: grp });
            }
          }
          if (fallbackUsers.length > 0) {
            memoryAllUsers = fallbackUsers;
            memoryAllUsersTs = Date.now();
            return fallbackUsers;
          }
        } catch {}
      }

      return memoryAllUsers || [];
    };

    const transMap = {
      "а": "a", "б": "b", "в": "v", "г": "h", "ґ": "g", "д": "d", "е": "e", "є": "ye",
      "ж": "zh", "з": "z", "и": "y", "і": "i", "ї": "yi", "й": "y", "к": "k", "л": "l",
      "м": "m", "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
      "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch", "ю": "yu", "я": "ya", "ь": ""
    };
    const toLatin = (s) => String(s || "").toLowerCase().split("").map(c => transMap[c] !== undefined ? transMap[c] : c).join("");

    const searchUsers = async (query) => {
      const all = await getAllUsers();
      if (!query || !query.trim()) return all;
      const rawQ = query.trim().toLowerCase().replace(/^@/, "").replace(/^#?id:?\s*/i, "");
      if (!rawQ) return all;
      const words = rawQ.split(/\s+/).filter(Boolean);

      const norm = (s) => String(s || "").toLowerCase().replace(/i/g, "і");

      return all.filter(u => {
        const idStr = String(u.id || "").toLowerCase();
        const uname = String(u.username || "").toLowerCase();
        const name = String(u.name || "").toLowerCase();
        const fn = String(u.first_name || "").toLowerCase();
        const ln = String(u.last_name || "").toLowerCase();
        const grp = String(u.group || "").toLowerCase();
        const lat = toLatin(name) + " " + toLatin(fn) + " " + toLatin(ln);

        const target1 = `${idStr} ${uname} ${name} ${fn} ${ln} ${grp} ${lat}`;
        const target2 = norm(target1);

        return words.every(w => {
          const nw = norm(w);
          return target1.includes(w) || target2.includes(nw) || target1.includes(toLatin(w));
        });
      });
    };

    const renderSearchResults = async (query, targetChatId, page = 0, editMsgId = null) => {
      const cleanQ = (query || "").trim();
      const matches = await searchUsers(cleanQ);
      const PAGE_SIZE = 8;
      const totalPages = Math.ceil(matches.length / PAGE_SIZE) || 1;
      const currentPage = Math.max(0, Math.min(page, totalPages - 1));
      const pageItems = matches.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

      if (!matches.length) {
        const notFoundText =
          `😕 За запитом «<b>${escapeHtml(cleanQ)}</b>» нічого не знайдено серед користувачів розкладу.\n\n` +
          `Спробуйте ввести частину імені (наприклад, <i>Мілана</i>, <i>Максим</i>), прізвище, групу (<i>ФЕП-21</i>), @username або цифри Telegram ID.`;
        if (editMsgId) {
          await api("editMessageText", {
            chat_id: targetChatId,
            message_id: editMsgId,
            text: notFoundText,
            parse_mode: "HTML",
          });
        } else {
          await api("sendMessage", {
            chat_id: targetChatId,
            text: notFoundText,
            parse_mode: "HTML",
          });
        }
        return;
      }

      let header = cleanQ
        ? `🔎 <b>Знайдено користувачів (${matches.length}) за запитом «${escapeHtml(cleanQ)}»:</b>`
        : `👥 <b>Усі користувачі розкладу: ${matches.length}</b>`;

      if (totalPages > 1) {
        header += ` <i>(стор. ${currentPage + 1}/${totalPages})</i>`;
      }
      header += `\n\nОберіть користувача кнопкою нижче, щоб розпочати прямий діалог 👇`;

      const rows = pageItems.map(u => {
        const uLabel = `${u.name || "Студент"}${u.username ? ` (@${u.username})` : ""} · ${u.group || "ФЕП"}`;
        return [{ text: `👤 ${uLabel.slice(0, 42)}`, callback_data: `adm:chat:${u.id}` }];
      });

      const navRow = [];
      if (currentPage > 0) {
        navRow.push({ text: "⬅️ Назад", callback_data: `adm:find:${encodeURIComponent(cleanQ)}:${currentPage - 1}` });
      }
      if (totalPages > 1) {
        navRow.push({ text: `📄 ${currentPage + 1}/${totalPages}`, callback_data: "adm:noop" });
      }
      if (currentPage < totalPages - 1) {
        navRow.push({ text: "Вперед ➡️", callback_data: `adm:find:${encodeURIComponent(cleanQ)}:${currentPage + 1}` });
      }
      if (navRow.length > 0) rows.push(navRow);

      const markup = { inline_keyboard: rows };

      if (editMsgId) {
        await api("editMessageText", {
          chat_id: targetChatId,
          message_id: editMsgId,
          text: header,
          parse_mode: "HTML",
          reply_markup: markup,
        });
      } else {
        await api("sendMessage", {
          chat_id: targetChatId,
          text: header,
          parse_mode: "HTML",
          reply_markup: markup,
        });
      }
    };

    const resolveTargetUserId = async (query) => {
      if (!query) return null;
      const s = String(query).trim();
      const digitsOnly = s.replace(/^[#id\s]+/i, "").replace(/[^\d]/g, "");
      if (digitsOnly.length >= 5 && /^\d+$/.test(digitsOnly)) {
        return digitsOnly;
      }
      const cleanUname = s.replace(/^@/, "").toLowerCase();
      if (!cleanUname) return null;

      if (memoryUsernameToUid.has(cleanUname)) {
        return memoryUsernameToUid.get(cleanUname);
      }

      const all = await getAllUsers();
      const found = all.find(u =>
        (u.username || "").toLowerCase() === cleanUname ||
        (u.name || "").toLowerCase() === cleanUname ||
        String(u.id) === cleanUname
      );
      if (found) {
        if (found.username) memoryUsernameToUid.set(found.username.toLowerCase(), String(found.id));
        return found.id;
      }
      return null;
    };

    const getUserCardInfo = async (uid) => {
      const sUid = String(uid);
      if (memoryUserCards.has(sUid)) {
        return { ...memoryUserCards.get(sUid) };
      }
      let info = { id: sUid, name: "Користувач", username: "", group: "не обрано" };
      if (KV && !checkKvBlocked()) {
        try {
          const raw = await globalSafeKvGet(KV, "uinfo:" + uid);
          if (raw) Object.assign(info, JSON.parse(raw));
        } catch {}
      }
      if (info.name === "Користувач" || !info.username) {
        const all = await getAllUsers();
        const found = all.find(u => String(u.id) === sUid);
        if (found) Object.assign(info, found);
      }
      if (!info.group || info.group === "не обрано") {
        const p = await getPrefs(uid);
        if (p?.group) info.group = p.group;
      }
      memoryUserCards.set(sUid, info);
      return info;
    };

    const handleAdminAction = async (msgText, currentMsg, activeChatId) => {
      const cleanText = (msgText || "").trim();
      if (!cleanText) return false;

      const firstToken = cleanText.split(/\s+/)[0] || "";
      const cmd = firstToken.toLowerCase().replace(/@\w+$/, "");
      const remainder = cleanText.slice(firstToken.length).trim();

      // 0. /setsupport or /setgroup
      if (cmd === "/setsupport" || cmd === "/setgroup" || cmd === "/connectgroup") {
        memorySupportGroupId = String(activeChatId);
        await safeKvPut("active_support_group_id", String(activeChatId));
        await api("sendMessage", {
          chat_id: activeChatId,
          text: `✅ <b>Цю групу успішно встановлено як офіційну групу підтримки розкладу!</b>\n🆔 <b>Chat ID:</b> <code>${activeChatId}</code>\n\nТепер усі звернення від студентів будуть надходити сюди, а ваші відповіді (Reply) надсилатимуться студентам від імені бота.`,
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 1. Exit active direct chat session
      if (cmd === "/stop" || cmd === "/close" || cmd === "/exit") {
        await deleteActiveChat(activeChatId);
        await api("sendMessage", {
          chat_id: activeChatId,
          text: "⏹ <b>Режим прямого діалогу завершено.</b> Повідомлення більше не пересилаються користувачу.\n\n<i>Щоб знову комусь написати:</i> /users <i>або</i> <code>/find &lt;ім'я&gt;</code>",
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 2. /id or /status
      if (cmd === "/id" || cmd === "/status") {
        const uId = String(currentMsg?.from?.id || "");
        await api("sendMessage", {
          chat_id: activeChatId,
          text: `ℹ️ <b>Статус бота:</b> активний\n🆔 <b>Chat ID:</b> <code>${activeChatId}</code>\n👤 <b>Ваш Telegram ID:</b> <code>${uId}</code>`,
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 3. /users or /recent
      if (cmd === "/users" || cmd === "/recent") {
        await renderSearchResults(remainder, activeChatId, 0);
        return true;
      }

      // 4.5. /syncusers or /sync
      if (cmd === "/syncusers" || cmd === "/sync") {
        await api("sendMessage", {
          chat_id: activeChatId,
          text: "⏳ <b>Починаю синхронізацію користувачів з Firebase...</b>\nОновлюю імена, @юзернейми та групи в базі даних.",
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });

        let totalSynced = 0;
        let cursor = undefined;
        let pages = 0;
        const hasFirestore = !!env.GOOGLE_SERVICE_ACCOUNT;
        const botTok = env.BOT_TOKEN;

        try {
          do {
            const page = await KV.list({ prefix: "u:", limit: 25, cursor });
            cursor = page.cursor;
            pages++;

            const batch = page.keys.map(async (key) => {
              const uid = key.name.slice(2);
              if (!uid) return false;
              let grp = "";
              try {
                const raw = await KV.get(key.name);
                if (raw) {
                  const p = JSON.parse(raw);
                  grp = p?.group || "";
                }
              } catch {}
              if (LEGACY_GROUP_NAMES[grp]) grp = LEGACY_GROUP_NAMES[grp];

              let name = "";
              let username = "";
              let firstName = "";
              let lastName = "";
              try {
                const rawInfo = await KV.get("uinfo:" + uid);
                if (rawInfo) {
                  const inf = JSON.parse(rawInfo);
                  name = inf.name || "";
                  username = (inf.username || "").replace(/^@/, "");
                  if (!grp && inf.group) grp = inf.group;
                }
              } catch {}

              if ((!name && !username) && botTok) {
                try {
                  const tgRes = await fetch(`https://api.telegram.org/bot${botTok}/getChat`, {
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
                      await safeKvPut("uinfo:" + uid, JSON.stringify({ id: uid, name, username, group: grp }), { expirationTtl: 86400 * 30 });
                    }
                  }
                } catch {}
              }

              const fullName = name || [firstName, lastName].filter(Boolean).join(" ") || (username ? `@${username}` : "");
              const displayName = username
                ? (fullName && fullName !== `@${username}` ? `${fullName} (@${username})` : `@${username}`)
                : (fullName || "Користувач");

              if (!hasFirestore) return false;

              const fields = { id: { stringValue: uid } };
              const updateMask = ["id"];
              if (grp) { fields.group = { stringValue: grp }; updateMask.push("group"); }
              if (firstName) { fields.first_name = { stringValue: firstName }; updateMask.push("first_name"); }
              if (lastName) { fields.last_name = { stringValue: lastName }; updateMask.push("last_name"); }
              if (username) { fields.username = { stringValue: username }; updateMask.push("username"); }
              if (fullName) { fields.name = { stringValue: fullName }; fields.full_name = { stringValue: fullName }; updateMask.push("name", "full_name"); }
              if (displayName) { fields.display_name = { stringValue: displayName }; updateMask.push("display_name"); }

              const maskParams = updateMask.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
              const firestoreUrl = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uid}?${maskParams}`;
              const res = await googleFetch(env,firestoreUrl, {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ fields }),
                signal: AbortSignal.timeout(5000)
              });
              return res.ok;
            });

            const resList = await Promise.all(batch);
            totalSynced += resList.filter(Boolean).length;
          } while (cursor && pages < 10);

          await api("sendMessage", {
            chat_id: activeChatId,
            text: `✅ <b>Синхронізацію успішно завершено!</b>\n👥 Оновлено у Firebase: <b>${totalSynced}</b> користувачів.\n\nТепер у Firebase і в адмінці відображаються реальні імена та @юзернейми.`,
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
        } catch (e) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: `⚠️ Помилка синхронізації: ${e.message}`,
            reply_to_message_id: currentMsg?.message_id,
          });
        }
        return true;
      }

      // 4. /find or /user or /search
      if (cmd === "/find" || cmd === "/user" || cmd === "/search") {
        if (!remainder) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: "ℹ️ <b>Формат пошуку:</b>\n<code>/find &lt;юзернейм, ім'я або група&gt;</code>\n\nМожна шукати навіть по одній букві або цифрі, наприклад: <code>/find м</code> або <code>/find 21</code>",
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
          return true;
        }

        await renderSearchResults(remainder, activeChatId, 0);
        return true;
      }

      // 5. /chat or /talk
      if (cmd === "/chat" || cmd === "/talk") {
        if (!remainder) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: "ℹ️ <b>Формат команди:</b>\n<code>/chat &lt;id або @username або ім'я&gt;</code>\n\nПриклад:\n<code>/chat 918235475</code>\n<code>/chat @taras</code>\n<code>/chat мілана</code>\n\nДля перегляду списку всіх користувачів: /users",
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
          return true;
        }

        let targetUid = await resolveTargetUserId(remainder);
        if (!targetUid) {
          // Search candidates
          const matches = await searchUsers(remainder);
          if (matches.length === 1) {
            targetUid = matches[0].id;
          } else if (matches.length > 1) {
            await renderSearchResults(remainder, activeChatId, 0);
            return true;
          } else {
            await api("sendMessage", {
              chat_id: activeChatId,
              text: `❌ Користувача «<b>${escapeHtml(remainder)}</b>» не знайдено.\nСпробуйте пошук: <code>/find ${escapeHtml(remainder)}</code> або відкрийте <code>/users</code>.`,
              parse_mode: "HTML",
              reply_to_message_id: currentMsg?.message_id,
            });
            return true;
          }
        }

        await setActiveChat(activeChatId, targetUid);
        const uinfo = await getUserCardInfo(targetUid);

        const cardText =
          `🟢 <b>Режим прямого діалогу активовано!</b>\n\n` +
          `👤 <b>Користувач:</b> <a href="tg://user?id=${targetUid}">${escapeHtml(uinfo.name)}</a> ${uinfo.username ? `(@${escapeHtml(uinfo.username)})` : ""}\n` +
          `🎓 <b>Група:</b> ${escapeHtml(uinfo.group)}\n` +
          `🆔 <b>ID:</b> <code>#id${targetUid}</code>\n\n` +
          `💬 <b>Тепер надсилайте сюди будь-що:</b> текст, фото, голосові, кружечки, файли, стікери — вони будуть миттєво доставлені студенту від імені бота!\n\n` +
          `👉 <i>Для завершення натисніть кнопку нижче або надішліть:</i> <code>/stop</code>`;

        await api("sendMessage", {
          chat_id: activeChatId,
          text: cardText,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [{ text: "⏹ Завершити діалог", callback_data: "adm:stop" }]
            ]
          },
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 6. /send, /reply, /write, /dm, /msg
      if (cmd === "/send" || cmd === "/reply" || cmd === "/write" || cmd === "/dm" || cmd === "/msg") {
        const parts = remainder.split(/\s+/);
        const targetParam = parts[0];
        const replyBody = parts.slice(1).join(" ");

        if (targetParam) {
          const targetUid = await resolveTargetUserId(targetParam);
          if (!targetUid) {
            await api("sendMessage", {
              chat_id: activeChatId,
              text: `❌ Користувача «<b>${escapeHtml(targetParam)}</b>» не знайдено. Перевірте ID або скористайтесь /users.`,
              parse_mode: "HTML",
              reply_to_message_id: currentMsg?.message_id,
            });
            return true;
          }

          let sendRes;
          if (replyBody) {
            sendRes = await api("sendMessage", {
              chat_id: targetUid,
              text: replyBody,
            });
          } else if (currentMsg?.reply_to_message) {
            sendRes = await api("copyMessage", {
              chat_id: targetUid,
              from_chat_id: activeChatId,
              message_id: currentMsg.reply_to_message.message_id,
            });
          } else if (!currentMsg?.text) {
            sendRes = await api("copyMessage", {
              chat_id: targetUid,
              from_chat_id: activeChatId,
              message_id: currentMsg.message_id,
            });
          } else {
            await api("sendMessage", {
              chat_id: activeChatId,
              text: "ℹ️ <b>Формат команди:</b>\n<code>/send &lt;id_або_юзернейм&gt; &lt;текст повідомлення&gt;</code>\n\nАбо відкрийте повноцінний чат: <code>/chat &lt;id&gt;</code>",
              parse_mode: "HTML",
              reply_to_message_id: currentMsg?.message_id,
            });
            return true;
          }

          if (sendRes?.ok) {
            await api("setMessageReaction", {
              chat_id: activeChatId,
              message_id: currentMsg.message_id,
              reaction: [{ type: "emoji", emoji: "👍" }],
            }).catch(() => null);
          } else {
            await api("sendMessage", {
              chat_id: activeChatId,
              text: `⚠️ Не вдалося надіслати до <code>#id${targetUid}</code>: ${escapeHtml(sendRes?.description || "помилка")}`,
              parse_mode: "HTML",
              reply_to_message_id: currentMsg?.message_id,
            });
          }
          return true;
        }
      }

      // 7. /broadcast, /bc, /announce, /mes
      if (cmd === "/broadcast" || cmd === "/bc" || cmd === "/announce" || (cmd === "/mes" && remainder)) {
        if (!remainder) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: "📢 <b>Формат розсилки:</b>\n<code>/broadcast &lt;all або група&gt; &lt;текст&gt;</code>\n\nПриклади:\n<code>/broadcast all Завтра університет працює дистанційно!</code>\n<code>/broadcast ФЕП-13с Пари з математики перенесено на 11:50</code>\n<code>/broadcast Завтра скорочений розклад</code> <i>(для всіх)</i>",
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
          return true;
        }

        const parts = remainder.split(/\s+/);
        let targetGroup = "all";
        let bcText = remainder;
        const firstWord = parts[0].toLowerCase();
        if (firstWord === "all" || firstWord === "всі" || /^(fep|феп|fes|фес|fei|феі|fem|фем|fel|фел)/i.test(firstWord)) {
          targetGroup = parts[0];
          bcText = parts.slice(1).join(" ").trim();
        }
        if (!bcText) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: "⚠️ Введіть текст повідомлення для розсилки.",
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
          return true;
        }

        const isAll = targetGroup.toLowerCase() === "all" || targetGroup.toLowerCase() === "всі";
        await api("sendMessage", {
          chat_id: activeChatId,
          text: `⏳ <b>Запуск розсилки...</b>\nЦільова аудиторія: ${isAll ? "📢 Усі зареєстровані студенти" : `👥 Група ${escapeHtml(targetGroup)}`}`,
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });

        const users = await getAllUsers();
        let sent = 0, failed = 0, total = 0;
        const headerPrefix = !isAll
          ? `📢 <b>Оголошення для групи ${escapeHtml(targetGroup)}:</b>\n\n`
          : `📢 <b>Загальне оголошення:</b>\n\n`;
        const fullMsg = `${headerPrefix}${escapeHtml(bcText)}`;

        for (const u of users) {
          if (!u.id) continue;
          if (!isAll) {
            const userGroup = (u.group || "").trim();
            if (normGroup(userGroup) !== normGroup(targetGroup)) continue;
          }
          total++;
          const r = await api("sendMessage", {
            chat_id: u.id,
            text: fullMsg,
            parse_mode: "HTML",
          });
          if (r?.ok) sent++; else failed++;
          await new Promise(res => setTimeout(res, 35));
        }

        await api("sendMessage", {
          chat_id: activeChatId,
          text: `✅ <b>Розсилку завершено!</b>\n\n👥 Знайдено студентів: ${total}\n📨 Успішно надіслано: ${sent}\n❌ Помилок: ${failed}`,
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 8. /stats
      if (cmd === "/stats") {
        const users = await getAllUsers();
        const totalUsers = users.length;
        const groups = {};
        for (const u of users) {
          const g = u.group || "Не обрано";
          groups[g] = (groups[g] || 0) + 1;
        }
        const topGroups = Object.entries(groups)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([g, count]) => `• <b>${escapeHtml(g)}:</b> ${count}`)
          .join("\n");

        const activeChat = await getActiveChat(activeChatId);
        const supGroup = await getActiveSupportGroupId();

        const statsText =
          `📊 <b>Статистика бота розкладу:</b>\n\n` +
          `👥 <b>Всього користувачів:</b> ${totalUsers}\n` +
          `💬 <b>Активний 1-on-1 діалог:</b> ${activeChat ? `<code>#id${activeChat}</code>` : "немає"}\n` +
          `🛡 <b>Група підтримки:</b> <code>${supGroup || "не підключено"}</code>\n\n` +
          `🎓 <b>Користувачі по групах:</b>\n${topGroups || "—"}`;

        await api("sendMessage", {
          chat_id: activeChatId,
          text: statsText,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "👥 Список користувачів", callback_data: "adm:find::0" },
                { text: "⚡ Додаток", web_app: { url: SITE_URL } }
              ]
            ]
          },
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 9. /unlink or /deleteuser
      if (cmd === "/unlink" || cmd === "/deleteuser") {
        if (!remainder) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: "ℹ️ <b>Формат:</b> <code>/unlink &lt;id або @username&gt;</code>",
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
          return true;
        }
        const targetUid = await resolveTargetUserId(remainder);
        if (!targetUid) {
          await api("sendMessage", {
            chat_id: activeChatId,
            text: `❌ Користувача «${escapeHtml(remainder)}» не знайдено.`,
            parse_mode: "HTML",
            reply_to_message_id: currentMsg?.message_id,
          });
          return true;
        }

        const hasFirestore = !!env.GOOGLE_SERVICE_ACCOUNT;
        if (hasFirestore) {
          try {
            await googleFetch(env,`https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${targetUid}`, {
              method: "DELETE"
            });
          } catch {}
        }
        if (KV && !checkKvBlocked()) {
          try {
            await safeKvDelete(kvKey(targetUid));
            await safeKvDelete("uinfo:" + targetUid);
          } catch {}
        }
        memoryAllUsers = (memoryAllUsers || []).filter(u => String(u.id) !== String(targetUid));

        await api("sendMessage", {
          chat_id: activeChatId,
          text: `✅ Користувача <code>#id${targetUid}</code> успішно відв'язано та очищено!`,
          parse_mode: "HTML",
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      // 10. /help or /admin
      if (cmd === "/help" || cmd === "/admin") {
        const helpText =
          `🛠 <b>Панель адміністратора та підтримки:</b>\n\n` +
          `👥 <code>/users</code> — переглянути всіх користувачів з кнопками вибору\n` +
          `🔎 <code>/find &lt;запит&gt;</code> — пошук студента по імені, юзернейму, групі або ID\n` +
          `💬 <code>/chat &lt;id або @username&gt;</code> — відкрити прямий 1-on-1 діалог зі студентом\n` +
          `⏹ <code>/stop</code> — завершити відкритий діалог\n` +
          `✉️ <code>/send &lt;id&gt; &lt;текст&gt;</code> — надіслати повідомлення користувачу\n` +
          `📢 <code>/broadcast &lt;all або група&gt; &lt;текст&gt;</code> — розсилка студентам\n` +
          `📊 <code>/stats</code> — переглянути статистику студентів та груп\n` +
          `🔓 <code>/unlink &lt;id&gt;</code> — відв'язати студента\n` +
          `ℹ️ <code>/id</code> — перевірити ID поточного чату та свій ID\n\n` +
          `💡 <i>У групі підтримки можна просто зробити <b>Reply</b> на повідомлення студента!</i>`;

        await api("sendMessage", {
          chat_id: activeChatId,
          text: helpText,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "👥 Список користувачів", callback_data: "adm:find::0" },
                { text: "📊 Статистика", callback_data: "adm:stats" }
              ],
              [
                { text: "⚡ Відкрити розклад на сайті", web_app: { url: SITE_URL } }
              ]
            ]
          },
          reply_to_message_id: currentMsg?.message_id,
        });
        return true;
      }

      return false;
    };




    const ONBOARD = {
      welcome: (name) =>
        `👋 Привіт, *${esc(name || "студенте")}\\!*\n\n` +
        `Я — бот розкладу ЛНУ\\. Покажу пари на сьогодні, завтра або на весь тиждень — прямо з розкладу деканату\\.\n\n` +
        `Напиши назву своєї групи, наприклад *ФЕП\\-13*, і я знайду її 👇`,

      askGroup:
        `🔎 Напиши назву групи \\(або її початок\\), наприклад *ФЕП\\-13* або *ПМІ\\-2*`,

      pickGroup: (q) =>
        `🔎 За запитом *${esc(q)}* знайшов такі групи\\. Обери свою:`,

      notFound: (q) =>
        `😕 За запитом *${esc(q)}* нічого не знайдено\\.\n\nСпробуй інакше, наприклад *ФЕП\\-1* — я покажу всі групи, що починаються так\\.`,

      loading: (g) => `⏳ Завантажую розклад групи *${esc(g)}*…`,

      subgroup:
        `👥 *Ваша підгрупа*\n\n` +
        `Лабораторні поділені між підгрупами\\. Обери свою, щоб не бачити зайвого\\.\n\n` +
        `_Змінити завжди можна через ⚙️ у головному меню_`,

      eng:
        `🇬🇧 *Англійська мова*\n\n` +
        `Заняття з іноземної йдуть у збірних групах з різними викладачами\\. ` +
        `Обери свого — і я показуватиму тільки твою пару\\.\n\n` +
        `_Якщо не знаєш — обери «Всі»_`,

      done: (prefs) =>
        `✅ *Все готово\\!*\n\n` +
        `┣ 🎓 Група: *${esc(prefs.group)}*\n` +
        `┣ 👥 Підгрупа: *${esc(subLabel(prefs.subgroup))}*\n` +
        `┗ 🇬🇧 Англійська: *${esc(engLabel(prefs.eng))}*\n\n` +
        `Натискай кнопки нижче — і розклад одразу тут 👇`,
    };

    const menuText = (prefs) => {
      const tIso = isoOf(today);
      const inBreak = isInExamOrWinterBreak(tIso);
      const official = getOfficialWinterExams(prefs?.group);
      const lastExam = official.length ? official[official.length - 1].isoDate : EXAM_SESSION_DEFAULT_END_ISO;
      const statusLine = inBreak
        ? (tIso > lastExam ? `❄️ Зараз: *Зимові канікули \\(до 8 лютого\\)*` : `🎓 Зараз: *Зимова екзаменаційна сесія*`)
        : `🗓 Зараз: *${esc(getWeekParity(today))}*`;
      return `📋 *Розклад ${esc(prefs.group)}*\n\n` +
        `_${esc(subLabel(prefs.subgroup))} · Англ\\.: ${esc(engLabel(prefs.eng))}_\n` +
        `${statusLine}\n\n` +
        `Обери що показати 👇`;
    };





    const backRow = (to) => [{ text: "⬅️ Назад", callback_data: to }];

    const kb = {
      main: (prefs) => {
        const showExamsBtn = isInExamOrWinterBreak(isoOf(today)) && getOfficialWinterExams(prefs?.group).length > 0;
        return {
          inline_keyboard: [
            [
              { text: "⚡️ Зараз / Наступна", callback_data: "sched:now" },
            ],
            ...(showExamsBtn ? [[
              { text: "🎓 Розклад іспитів", callback_data: "sched:exams" },
            ]] : []),
            [
              { text: "📌 Сьогодні",  callback_data: "sched:today"    },
              { text: "📍 Завтра",    callback_data: "sched:tomorrow"  },
            ],
            [
              { text: "📅 Цей тиждень",   callback_data: "sched:week"     },
              { text: "📆 Наст. тиждень", callback_data: "sched:nextweek" },
            ],
            [
              { text: "📊 Мої бали", callback_data: "dekanat:menu" },
              { text: "🔗 Прив'язати сайт", callback_data: "link:site" },
            ],
            [
              { text: `⚙️ ${prefs?.group ?? "Налаштування"} · ${subLabel(prefs?.subgroup ?? "all")}`, callback_data: "settings:menu" },
            ],
            [
              { text: "📱 Відкрити додаток", web_app: { url: SITE_URL } },
            ],
          ],
        };
      },

      nowKb: () => ({
        inline_keyboard: [
          [
            { text: "🔄 Оновити", callback_data: "sched:now" },
            { text: "📌 Сьогодні", callback_data: "sched:today" },
          ],
          backRow("settings:back"),
        ],
      }),

      dekanat: () => ({
        inline_keyboard: [
          [
            { text: "🔄 Оновити бали", callback_data: "dekanat:refresh" },
            { text: "📱 Відкрити в додатку", web_app: { url: SITE_URL } },
          ],
          backRow("settings:back"),
        ],
      }),

      dekanatLoginPrompt: () => ({
        inline_keyboard: [
          [
            { text: "🔐 Увійти в додатку", web_app: { url: SITE_URL } },
          ],
          backRow("settings:back"),
        ],
      }),

      linkCancel: () => ({
        inline_keyboard: [
          [{ text: "❌ Скасувати", callback_data: "link:cancel" }],
        ],
      }),

      groupOptions: (options) => ({
        inline_keyboard: [
          ...options.map((g, i) => [{ text: `🎓 ${g}`, callback_data: `onboard:group:${i}` }]),
          [{ text: "🔎 Шукати інакше", callback_data: "onboard:group:again" }],
        ],
      }),

      retryGroup: () => ({
        inline_keyboard: [[{ text: "🔎 Обрати іншу групу", callback_data: "onboard:group:again" }]],
      }),

      pickSubgroup: (current, prefix, withBack) => ({
        inline_keyboard: [
          [
            { text: `${current === "1"   ? "✅ " : ""}Підгрупа 1`, callback_data: `${prefix}:1`   },
            { text: `${current === "2"   ? "✅ " : ""}Підгрупа 2`, callback_data: `${prefix}:2`   },
            { text: `${current === "all" ? "✅ " : ""}Всі`,        callback_data: `${prefix}:all` },
          ],
          ...(withBack ? [backRow("settings:menu")] : []),
        ],
      }),

      pickEng: (teachers, current, prefix, withBack) => {
        const rows = teachers.map((t, i) => [{ text: `${t === current ? "✅ " : ""}${shortTeacher(t)}`, callback_data: `${prefix}:${i}` }]);
        rows.push([{ text: `${(!current || current === "all") ? "✅ " : ""}👥 Не знаю / всі`, callback_data: `${prefix}:all` }]);
        if (withBack) rows.push(backRow("settings:menu"));
        return { inline_keyboard: rows };
      },

      settings: (info) => ({
        inline_keyboard: [
          [{ text: "🎓 Змінити групу", callback_data: "settings:group" }],
          ...(info?.hasSubgroups ? [[{ text: "👥 Змінити підгрупу", callback_data: "settings:subgroup" }]] : []),
          ...(info?.engTeachers?.length ? [[{ text: "🇬🇧 Викладач англійської", callback_data: "settings:eng" }]] : []),
          backRow("settings:back"),
        ],
      }),
    };


    const show = async (text, markup) => {
      if (msgId) {
        const r = await edit(chatId, msgId, text, markup);
        if (r?.ok) return;
      }
      await send(chatId, text, markup);
    };




    const msg = update.message;
    const cb  = update.callback_query;

    const chatId = String(msg?.chat?.id ?? cb?.message?.chat?.id ?? "");
    if (!chatId) return new Response("OK");

    const userId   = String(msg?.from?.id ?? cb?.from?.id ?? "");
    const userName = msg?.from?.first_name ?? cb?.from?.first_name ?? "";
    const msgId    = cb?.message?.message_id ?? null;

    const fromUser = msg?.from ?? cb?.from;
    if (fromUser) {
      if (ctx?.waitUntil) ctx.waitUntil(saveUserToFirebase(fromUser));
      else saveUserToFirebase(fromUser).catch(() => {});
    }

    // Admin interactive callbacks (works in both support group and private messages)
    if (cb && cb.data && cb.data.startsWith("adm:")) {
      const isXmice = userId === ADMIN_USER_ID;
      if (!isXmice) {
        await answer(cb.id, "⛔ Немає доступу");
        return new Response("OK");
      }

      const cbData = cb.data;

      if (cbData === "adm:noop") {
        await answer(cb.id);
        return new Response("OK");
      }

      if (cbData === "adm:stop") {
        await deleteActiveChat(chatId);
        await answer(cb.id, "⏹ Діалог завершено");
        const stopText =
          "⏹ <b>Режим прямого діалогу завершено.</b> Повідомлення більше не пересилаються користувачу.\n\n" +
          "<i>Щоб знову комусь написати:</i> /users <i>або</i> <code>/find &lt;ім'я&gt;</code>";
        try {
          await api("editMessageText", {
            chat_id: chatId,
            message_id: cb.message.message_id,
            text: stopText,
            parse_mode: "HTML",
          });
        } catch {
          await api("sendMessage", {
            chat_id: chatId,
            text: stopText,
            parse_mode: "HTML",
          });
        }
        return new Response("OK");
      }

      if (cbData.startsWith("adm:chat:")) {
        const targetUid = cbData.split(":")[2];
        if (targetUid) {
          await setActiveChat(chatId, targetUid);
          const uinfo = await getUserCardInfo(targetUid);
          await answer(cb.id, `🟢 Діалог з ${uinfo.name || "користувачем"} розпочато!`);

          const cardText =
            `🟢 <b>Режим прямого діалогу активовано!</b>\n\n` +
            `👤 <b>Користувач:</b> <a href="tg://user?id=${targetUid}">${escapeHtml(uinfo.name)}</a> ${uinfo.username ? `(@${escapeHtml(uinfo.username)})` : ""}\n` +
            `🎓 <b>Група:</b> ${escapeHtml(uinfo.group)}\n` +
            `🆔 <b>ID:</b> <code>#id${targetUid}</code>\n\n` +
            `💬 <b>Тепер надсилайте сюди будь-що:</b> текст, фото, голосові, кружечки, файли, стікери — вони будуть миттєво доставлені студенту від імені бота!\n\n` +
            `👉 <i>Для завершення натисніть кнопку нижче або надішліть:</i> <code>/stop</code>`;

          try {
            await api("editMessageText", {
              chat_id: chatId,
              message_id: cb.message.message_id,
              text: cardText,
              parse_mode: "HTML",
              reply_markup: {
                inline_keyboard: [
                  [{ text: "⏹ Завершити діалог", callback_data: "adm:stop" }]
                ]
              },
            });
          } catch {
            await api("sendMessage", {
              chat_id: chatId,
              text: cardText,
              parse_mode: "HTML",
              reply_markup: {
                inline_keyboard: [
                  [{ text: "⏹ Завершити діалог", callback_data: "adm:stop" }]
                ]
              },
            });
          }
        }
        return new Response("OK");
      }

      const findMatch = cbData.match(/^adm:find:(.*?):(-?\d+)$/);
      if (findMatch) {
        const q = decodeURIComponent(findMatch[1] || "");
        const p = parseInt(findMatch[2], 10) || 0;
        await answer(cb.id);
        await renderSearchResults(q, chatId, p, cb.message.message_id);
        return new Response("OK");
      }

      if (cbData === "adm:stats") {
        await answer(cb.id);
        const users = await getAllUsers();
        const totalUsers = users.length;
        const groups = {};
        for (const u of users) {
          const g = u.group || "Не обрано";
          groups[g] = (groups[g] || 0) + 1;
        }
        const topGroups = Object.entries(groups)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([g, count]) => `• <b>${escapeHtml(g)}:</b> ${count}`)
          .join("\n");

        const activeChat = await getActiveChat(chatId);
        const supGroup = await getActiveSupportGroupId();

        const statsText =
          `📊 <b>Статистика бота розкладу:</b>\n\n` +
          `👥 <b>Всього користувачів:</b> ${totalUsers}\n` +
          `💬 <b>Активний 1-on-1 діалог:</b> ${activeChat ? `<code>#id${activeChat}</code>` : "немає"}\n` +
          `🛡 <b>Група підтримки:</b> <code>${supGroup || "не підключено"}</code>\n\n` +
          `🎓 <b>Користувачі по групах:</b>\n${topGroups || "—"}`;

        try {
          await api("editMessageText", {
            chat_id: chatId,
            message_id: cb.message.message_id,
            text: statsText,
            parse_mode: "HTML",
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "👥 Список користувачів", callback_data: "adm:find::0" },
                  { text: "⚡ Додаток", web_app: { url: SITE_URL } }
                ]
              ]
            }
          });
        } catch {}
        return new Response("OK");
      }

      await answer(cb.id);
      return new Response("OK");
    }

    const chatType = msg?.chat?.type || cb?.message?.chat?.type || "private";
    const isPrivate = chatType === "private";
    const isGroup = chatType === "group" || chatType === "supergroup";

    if (isGroup) {
      const groupText = msg?.text ? msg.text.trim() : (msg?.caption ? msg.caption.trim() : "");
      const firstToken = (groupText.split(/\s+/)[0] || "").toLowerCase().replace(/@\w+$/, "");

      // 1. /id or /status anywhere in any group
      if (firstToken === "/id" || firstToken === "/status") {
        await api("sendMessage", {
          chat_id: chatId,
          text: `ℹ️ <b>Статус бота:</b> активний\n🆔 <b>Chat ID:</b> <code>${chatId}</code>\n👤 <b>Ваш Telegram ID:</b> <code>${userId}</code>\n⚙️ <b>Тип чату:</b> <code>${chatType}</code>`,
          parse_mode: "HTML",
          reply_to_message_id: msg?.message_id,
        });
        return new Response("OK");
      }

      // 2. /setsupport or /setgroup by admin to bind any group as the support group
      if (firstToken === "/setsupport" || firstToken === "/setgroup" || firstToken === "/connectgroup") {
        if (isXmice) {
          memorySupportGroupId = String(chatId);
          await safeKvPut("active_support_group_id", String(chatId));
          await api("sendMessage", {
            chat_id: chatId,
            text: `✅ <b>Цю групу успішно встановлено як офіційну групу підтримки розкладу!</b>\n🆔 <b>Chat ID:</b> <code>${chatId}</code>\n\nТепер усі звернення від студентів надходитимуть сюди.`,
            parse_mode: "HTML",
            reply_to_message_id: msg?.message_id,
          });
          return new Response("OK");
        }
      }

      // 3. Support group message handling
      const activeSupGroup = await getActiveSupportGroupId();
      const isSupport = isSupportGroup(chatId) || String(chatId) === String(activeSupGroup);

      if (isSupport) {
        if (String(chatId) !== String(activeSupGroup)) {
          memorySupportGroupId = String(chatId);
          await safeKvPut("active_support_group_id", String(chatId));
        }
        if (msg?.migrate_to_chat_id) {
          memorySupportGroupId = String(msg.migrate_to_chat_id);
          await safeKvPut("active_support_group_id", String(msg.migrate_to_chat_id));
        }

        const handled = await handleAdminAction(groupText, msg, chatId);
        if (handled) return new Response("OK");

        // Check active direct chat session in the support group
        const activeTargetId = await getActiveChat(chatId);
        if (activeTargetId && msg) {
          const dedupeKey = `active_fwd:${chatId}:${msg.message_id}`;
          if (msg.message_id && isDuplicateEvent(dedupeKey, 60000)) return new Response("OK");
          const sendRes = await api("copyMessage", {
            chat_id: activeTargetId,
            from_chat_id: chatId,
            message_id: msg.message_id,
          });

          if (sendRes?.ok) {
            await api("setMessageReaction", {
              chat_id: chatId,
              message_id: msg.message_id,
              reaction: [{ type: "emoji", emoji: "👍" }],
            }).catch(() => null);
          } else {
            await api("sendMessage", {
              chat_id: chatId,
              text: `⚠️ Не вдалося доставити повідомлення до <code>#id${activeTargetId}</code>: ${escapeHtml(sendRes?.description || "користувач заблокував бота або сталася помилка")}`,
              parse_mode: "HTML",
              reply_to_message_id: msg.message_id,
            });
          }
          return new Response("OK");
        }

        if (msg?.reply_to_message) {
          const dedupeKey = `rep_fwd:${chatId}:${msg.message_id}`;
          if (msg.message_id && isDuplicateEvent(dedupeKey, 60000)) return new Response("OK");
          let targetUserId = null;
          const repMsg = msg.reply_to_message;
          const repMsgId = String(repMsg.message_id);

          // 1. Check RAM / KV / Firestore
          targetUserId = await getSupMessage(repMsgId, env);

          // 2. Regex search in text and caption
          if (!targetUserId) {
            const repText = repMsg.text || repMsg.caption || "";
            const m = repText.match(/(?:#id|ID:\s*|id:)(\d+)/i);
            if (m) targetUserId = m[1];
          }

          // 3. Search in entities (e.g. tg://user?id=123456 or text_mention)
          if (!targetUserId && repMsg.entities) {
            for (const ent of repMsg.entities) {
              if (ent.type === "text_link" && ent.url) {
                const um = ent.url.match(/tg:\/\/user\?id=(\d+)/);
                if (um) { targetUserId = um[1]; break; }
              }
              if (ent.type === "text_mention" && ent.user?.id) {
                targetUserId = String(ent.user.id);
                break;
              }
            }
          }

          // 4. Fallback to memoryLastUser / KV sup_last_user
          if (!targetUserId) {
            targetUserId = memoryLastUser;
            if (!targetUserId && KV) {
              try { targetUserId = await KV.get("sup_last_user"); } catch {}
            }
          }

          if (targetUserId) {
            let sendRes = await api("copyMessage", {
              chat_id: targetUserId,
              from_chat_id: chatId,
              message_id: msg.message_id,
            });

            // If copyMessage fails (e.g. privacy or restricted forwards), fallback to sendMessage
            if (!sendRes?.ok) {
              const replyText = msg.text || msg.caption || "";
              if (replyText) {
                sendRes = await api("sendMessage", {
                  chat_id: targetUserId,
                  text: replyText,
                });
              }
            }

            if (sendRes?.ok) {
              await api("setMessageReaction", {
                chat_id: chatId,
                message_id: msg.message_id,
                reaction: [{ type: "emoji", emoji: "👍" }],
              }).catch(() => null);
            } else {
              await api("sendMessage", {
                chat_id: chatId,
                text: `⚠️ Не вдалося надіслати відповідь користувачу <code>#id${targetUserId}</code>: ${escapeHtml(sendRes?.description || "користувач заблокував бота або сталася помилка")}`,
                parse_mode: "HTML",
                reply_to_message_id: msg.message_id,
              });
            }
            return new Response("OK");
          } else {
            await api("sendMessage", {
              chat_id: chatId,
              text: `⚠️ Не вдалося визначити ID студента для цього повідомлення. Будь ласка, зробіть Reply безпосередньо на повідомлення з тегом <code>#id...</code> або картку студента.`,
              parse_mode: "HTML",
              reply_to_message_id: msg.message_id,
            });
            return new Response("OK");
          }
        }
      }

      // Any other group message: do nothing, NEVER forward to support!
      return new Response("OK");
    }

    if (msg?.successful_payment) {
      const sp = msg.successful_payment;
      const stars = sp.total_amount;
      const donorName = fromUser?.first_name ? `${fromUser.first_name}${fromUser.last_name ? ' ' + fromUser.last_name : ''}` : (fromUser?.username ? `@${fromUser.username}` : "Студент");

      if (KV) {
        try {
          let list = [];
          const raw = await KV.get("stars_leaderboard");
          if (raw) list = JSON.parse(raw);
          const existing = list.find(d => String(d.id) === userId);
          if (existing) {
            existing.stars = (existing.stars || 0) + stars;
          } else {
            const p = await getPrefs(userId);
            list.push({
              id: userId,
              name: donorName,
              group: p?.group || "ФЕП",
              stars,
              badge: stars >= 25 ? "👑 Легенда" : stars >= 10 ? "🌟 Меценат" : "⭐️ Друг розкладу"
            });
          }
          list.sort((a, b) => (b.stars || 0) - (a.stars || 0));
          await safeKvPut("stars_leaderboard", JSON.stringify(list));
        } catch (e) {
          console.error("Failed to save donation to leaderboard:", e);
        }
      }

      await sendPlain(chatId, `⭐️ Щиро дякуємо за підтримку розкладу (${stars} Stars)!\n\nВи додані на Дошку пошани на сайті у розділі «Корисне». Бажаємо успішного семестру та високих оцінок! 🎉`);
      return new Response("OK");
    }

    const today    = nowKyiv();
    const tomorrow = addDays(today, 1);






    const askGroupSearch = async (prefs, intro) => {
      await setPrefs(userId, { ...(prefs ?? {}), await_group: true, group_options: undefined });
      await show(intro, null);
    };


    const handleGroupQuery = async (prefs, query) => {
      let options = [];
      try { options = (await getSuggestionGroups(query)).slice(0, 12); } catch {}
      if (!options.length) {
        await send(chatId, ONBOARD.notFound(query), null);
        return;
      }
      await setPrefs(userId, { ...(prefs ?? {}), await_group: true, group_options: options });
      await send(chatId, ONBOARD.pickGroup(query), kb.groupOptions(options));
    };


    const continueAfterGroup = async (prefs, info) => {
      if (info.hasSubgroups) {
        await setPrefs(userId, { ...prefs, step: "subgroup" });
        await show(ONBOARD.subgroup, kb.pickSubgroup(null, "onboard:sub", false));
        return;
      }
      await continueAfterSubgroup({ ...prefs, subgroup: "all" }, info);
    };

    const continueAfterSubgroup = async (prefs, info) => {
      if (info.engTeachers.length) {
        await setPrefs(userId, { ...prefs, step: "eng", eng_options: info.engTeachers });
        await show(ONBOARD.eng, kb.pickEng(info.engTeachers, null, "onboard:eng", false));
        return;
      }
      await finishSetup({ ...prefs, eng: "all" });
    };

    const finishSetup = async (prefs) => {
      const final = { ...prefs, step: "done" };
      delete final.await_group; delete final.group_options; delete final.eng_options;
      await setPrefs(userId, final);
      await show(ONBOARD.done(final), kb.main(final));
    };


    const chooseGroup = async (prefs, group) => {
      await show(ONBOARD.loading(group), null);
      let info;
      try { info = await loadGroupSchedule(group); }
      catch (e) {
        console.error("loadGroupSchedule:", e);
        await show(SCHEDULE_ERROR, kb.retryGroup());
        return;
      }
      const next = { ...(prefs ?? {}), group, subgroup: "all", eng: "all" };
      delete next.await_group; delete next.group_options;
      if (info.totalLessons === 0 && !isInExamOrWinterBreak(isoOf(today))) {
        await send(chatId, `📭 _Деканат ще не опублікував розклад групи ${esc(group)} на ці два тижні\\. Я все одно її запам'ятаю\\._`, null);
      }
      if (fromUser) {
        if (ctx?.waitUntil) ctx.waitUntil(saveUserToFirebase(fromUser, group));
        else saveUserToFirebase(fromUser, group).catch(() => {});
      }
      await continueAfterGroup(next, info);
    };




    if (cb) {
      await answer(cb.id);
      const prefs = await getPrefs(userId) ?? {};
      const data  = cb.data ?? "";


      if (data === "onboard:group:again") {
        await askGroupSearch(prefs, ONBOARD.askGroup);
        return new Response("OK");
      }
      if (data.startsWith("onboard:group:")) {
        const group = (prefs.group_options ?? [])[Number(data.split(":")[2])];
        if (!group) { await askGroupSearch(prefs, ONBOARD.askGroup); return new Response("OK"); }
        await chooseGroup(prefs, group);
        return new Response("OK");
      }


      if (data.startsWith("onboard:sub:")) {
        const subgroup = data.split(":")[2];
        if (!prefs.group) { await askGroupSearch(prefs, ONBOARD.askGroup); return new Response("OK"); }
        let info;
        try { info = await loadGroupSchedule(prefs.group); }
        catch { await show(SCHEDULE_ERROR, kb.retryGroup()); return new Response("OK"); }
        await continueAfterSubgroup({ ...prefs, subgroup }, info);
        return new Response("OK");
      }


      if (data.startsWith("onboard:eng:")) {
        const v = data.split(":")[2];
        const eng = v === "all" ? "all" : (prefs.eng_options ?? [])[Number(v)];
        if (!eng) { await askGroupSearch(prefs, ONBOARD.askGroup); return new Response("OK"); }
        await finishSetup({ ...prefs, eng });
        return new Response("OK");
      }


      if (!prefs || !prefs.group) {
        await askGroupSearch(prefs, ONBOARD.welcome(userName));
        return new Response("OK");
      }


      if (data.startsWith("sched:")) {
        let info;
        try { info = await getInfoFor(userId, prefs); }
        catch { await show(SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
        let text;
        if (data === "sched:now") {
          text = formatNow(today, info, prefs);
          await show(text, kb.nowKb());
          return new Response("OK");
        } else if (data === "sched:exams")    text = formatExams(today, info, prefs);
        else if (data === "sched:today")      text = formatDay(today, info, prefs);
        else if (data === "sched:tomorrow")   text = formatDay(tomorrow, info, prefs);
        else if (data === "sched:week")       text = formatWeek(mondayOf(today), info, prefs);
        else if (data === "sched:nextweek")   text = formatWeek(addDays(mondayOf(today), 7), info, prefs);
        else                                  text = menuText(prefs);
        await show(text, kb.main(prefs));
        return new Response("OK");
      }

      if (data === "dekanat:menu" || data === "dekanat:refresh") {
        const force = (data === "dekanat:refresh");
        const gradesData = await loadUserGrades(userId, prefs, force);
        if (!gradesData) {
          await show(NO_DEKANAT_CREDS_TEXT, kb.dekanatLoginPrompt());
          return new Response("OK");
        }
        const text = formatGrades(gradesData, prefs);
        await show(text, kb.dekanat());
        return new Response("OK");
      }


      if (data === "settings:menu") {
        let info = null;
        try { info = await getInfoFor(userId, prefs); } catch {}
        const text =
          `⚙️ *Налаштування*\n\n` +
          `┣ 🎓 Група: *${esc(prefs.group)}*\n` +
          `┣ 👥 Підгрупа: *${esc(subLabel(prefs.subgroup))}*\n` +
          `┗ 🇬🇧 Англійська: *${esc(engLabel(prefs.eng))}*`;
        await show(text, kb.settings(info ?? { hasSubgroups: true, engTeachers: [] }));
        return new Response("OK");
      }

      if (data === "settings:group") {
        await setPrefs(userId, { ...(prefs ?? {}), await_group: true, group_options: undefined });
        const text = `⚙️ *Зміна групи*\n\n_Поточна: ${esc(prefs.group)}_\n\n` + ONBOARD.askGroup;
        await show(text, {
          inline_keyboard: [
            [{ text: "⬅️ Назад", callback_data: "settings:menu" }]
          ]
        });
        return new Response("OK");
      }

      if (data === "settings:subgroup") {
        await show(`⚙️ *Зміна підгрупи*\n\n_Поточна: ${esc(subLabel(prefs.subgroup))}_`, kb.pickSubgroup(prefs.subgroup, "set:sub", true));
        return new Response("OK");
      }

      if (data === "settings:eng") {
        let info;
        try { info = await getInfoFor(userId, prefs); }
        catch { await show(SCHEDULE_ERROR, kb.settings(null)); return new Response("OK"); }
        if (!info.engTeachers.length) {
          await show(`🇬🇧 У розкладі групи ${esc(prefs.group)} зараз немає англійської у збірних групах\\.`, kb.settings(info));
          return new Response("OK");
        }
        await setPrefs(userId, { ...prefs, eng_options: info.engTeachers });
        await show(`⚙️ *Викладач англійської*\n\n_Поточний: ${esc(engLabel(prefs.eng))}_`, kb.pickEng(info.engTeachers, prefs.eng, "set:eng", true));
        return new Response("OK");
      }

      if (data === "settings:back") {
        await show(menuText(prefs), kb.main(prefs));
        return new Response("OK");
      }

      if (data.startsWith("set:sub:")) {
        const updated = { ...prefs, subgroup: data.split(":")[2] };
        await setPrefs(userId, updated);
        await show(`✅ *Підгрупу змінено на: ${esc(subLabel(updated.subgroup))}*`, kb.settings({ hasSubgroups: true, engTeachers: prefs.eng_options ?? [] }));
        return new Response("OK");
      }

      if (data.startsWith("set:eng:")) {
        const v = data.split(":")[2];
        const eng = v === "all" ? "all" : (prefs.eng_options ?? [])[Number(v)];
        const updated = { ...prefs, eng: eng ?? "all" };
        delete updated.eng_options;
        await setPrefs(userId, updated);
        await show(`✅ *Викладач англійської: ${esc(engLabel(updated.eng))}*`, kb.settings({ hasSubgroups: true, engTeachers: prefs.eng_options ?? [] }));
        return new Response("OK");
      }

if (data === "link:site") {
  if (!KV) {
    await sendPlain(chatId, "KV не налаштовано.");
    return new Response("OK");
  }
  const updated = { ...(prefs ?? {}), await_link_code: true };
  await setPrefs(userId, updated);

  const prompt =
    "Прив'язка до сайту\n\n" +
    "1) На сайті натисни: Увійти через Telegram -> через код\n" +
    "2) Сайт покаже 6-значний код\n" +
    "3) Надішли цей код сюди одним повідомленням\n\n" +
    "Приклад: 123456";

  if (msgId) {
    await editPlain(chatId, msgId, prompt, kb.linkCancel()).catch(() => null);
  } else {
    await sendPlain(chatId, prompt, kb.linkCancel());
  }
  return new Response("OK");
}

      if (data === "link:cancel") {
        const updated = { ...(prefs ?? {}) };
        delete updated.await_link_code;
        await setPrefs(userId, updated);
        await show(menuText(updated), kb.main(updated));
        return new Response("OK");
      }

      if (data.startsWith("stars:")) {
        const amount = Number(data.split(":")[1]) || 5;
        const title = amount === 1 ? "Кава для розкладу" : amount <= 5 ? "Піца для розкладу" : amount <= 15 ? "Меценат ФЕП" : "Легенда факультету";
        await api("sendInvoice", {
          chat_id: chatId,
          title,
          description: `${amount} ⭐️ на підтримку хостингу та розробки розкладу ФЕП`,
          payload: JSON.stringify({ uid: userId, stars: amount, ts: Date.now() }),
          currency: "XTR",
          prices: [{ label: `${amount} Stars`, amount }]
        });
        return new Response("OK");
      }

      return new Response("OK");
    }

    const forwardToSupport = async (studentMsg, studentPrefs) => {
      const sUser = studentMsg?.from || fromUser;
      const sUserId = String(sUser?.id || userId);
      const dedupeKey = `stud_fwd:${sUserId}:${studentMsg?.message_id}`;
      if (studentMsg?.message_id && isDuplicateEvent(dedupeKey, 60000)) return;

      let activeGroup = await getActiveSupportGroupId();
      const sFullName = [sUser?.first_name, sUser?.last_name].filter(Boolean).join(" ");
      const sUsername = sUser?.username ? `@${sUser.username}` : "";
      const sGroup = studentPrefs?.group || "не обрано";
      const sSubgroup = studentPrefs?.subgroup ? subLabel(studentPrefs.subgroup) : "всі";

      let userTag = "";
      if (sUsername && sFullName) {
        userTag = `${sUsername} (${sFullName})`;
      } else if (sUsername) {
        userTag = sUsername;
      } else if (sFullName) {
        userTag = sFullName;
      } else {
        userTag = "Студент";
      }

      const signature = `by ${userTag} (#id${sUserId})`;

      let lastUser = memoryLastUser;
      if (!lastUser && KV) {
        try { lastUser = await KV.get("sup_last_user"); } catch {}
      }
      let headerRes = null;

      // Only send student card when a DIFFERENT user writes, or after 5 minutes of inactivity
      if (lastUser !== sUserId || (Date.now() - memoryLastUserTs > 300000)) {
        memoryLastUser = sUserId;
        memoryLastUserTs = Date.now();
        await safeKvPut("sup_last_user", sUserId, { expirationTtl: 300 });

        const headerHtml =
          `📩 <b>Нове повідомлення від студента</b>\n` +
          `👤 <b>Користувач:</b> <a href="tg://user?id=${sUserId}">${escapeHtml(sFullName || "Студент")}</a> (${escapeHtml(sUsername || "немає ніка")})\n` +
          `🎓 <b>Група:</b> ${escapeHtml(sGroup)} (підгрупа: ${escapeHtml(sSubgroup)})\n` +
          `🆔 <b>ID:</b> <code>#id${sUserId}</code>\n\n` +
          `<i>Зробіть Reply на будь-яке повідомлення, щоб відповісти студенту від імені бота 👇</i>`;

        headerRes = await api("sendMessage", {
          chat_id: activeGroup,
          text: headerHtml,
          parse_mode: "HTML",
        });

        if (!headerRes?.ok && headerRes?.parameters?.migrate_to_chat_id) {
          activeGroup = String(headerRes.parameters.migrate_to_chat_id);
          await safeKvPut("active_support_group_id", activeGroup);
          headerRes = await api("sendMessage", {
            chat_id: activeGroup,
            text: headerHtml,
            parse_mode: "HTML",
          });
        }
      }

      let sentMsgId = null;

      if (studentMsg?.text) {
        // Text message: append signature at bottom
        const sigHtml = `\n\n<i>by ${escapeHtml(userTag)} (<code>#id${sUserId}</code>)</i>`;
        let textToSend = escapeHtml(studentMsg.text) + sigHtml;
        if (textToSend.length > 4000) {
          const maxBody = 4000 - sigHtml.length;
          textToSend = escapeHtml(studentMsg.text.slice(0, maxBody)) + "..." + sigHtml;
        }

        let sentRes = await api("sendMessage", {
          chat_id: activeGroup,
          text: textToSend,
          parse_mode: "HTML",
        });

        if (!sentRes?.ok && sentRes?.parameters?.migrate_to_chat_id) {
          activeGroup = String(sentRes.parameters.migrate_to_chat_id);
          await safeKvPut("active_support_group_id", activeGroup);
          sentRes = await api("sendMessage", {
            chat_id: activeGroup,
            text: textToSend,
            parse_mode: "HTML",
          });
        }
        sentMsgId = sentRes?.result?.message_id;
      } else if (studentMsg) {
        // Media messages: photo, video, audio, document, voice, sticker, etc.
        const canHaveCaption = Boolean(
          studentMsg.photo ||
          studentMsg.video ||
          studentMsg.audio ||
          studentMsg.document ||
          studentMsg.animation ||
          studentMsg.voice
        );

        if (canHaveCaption) {
          const baseCaption = studentMsg.caption ? `${studentMsg.caption}\n\n` : "";
          let mediaCaption = `${baseCaption}${signature}`;
          if (mediaCaption.length > 1024) {
            const maxBase = 1020 - signature.length;
            mediaCaption = `${studentMsg.caption.slice(0, maxBase)}...\n\n${signature}`;
          }

          let copyRes = await api("copyMessage", {
            chat_id: activeGroup,
            from_chat_id: chatId,
            message_id: studentMsg.message_id,
            caption: mediaCaption,
          });

          if (!copyRes?.ok && copyRes?.parameters?.migrate_to_chat_id) {
            activeGroup = String(copyRes.parameters.migrate_to_chat_id);
            await safeKvPut("active_support_group_id", activeGroup);
            copyRes = await api("copyMessage", {
              chat_id: activeGroup,
              from_chat_id: chatId,
              message_id: studentMsg.message_id,
              caption: mediaCaption,
            });
          }
          sentMsgId = copyRes?.result?.message_id;
        } else {
          // Stickers, video notes (кружечки), etc. that cannot have a caption
          let copyRes = await api("copyMessage", {
            chat_id: activeGroup,
            from_chat_id: chatId,
            message_id: studentMsg.message_id,
          });

          if (!copyRes?.ok && copyRes?.parameters?.migrate_to_chat_id) {
            activeGroup = String(copyRes.parameters.migrate_to_chat_id);
            await safeKvPut("active_support_group_id", activeGroup);
            copyRes = await api("copyMessage", {
              chat_id: activeGroup,
              from_chat_id: chatId,
              message_id: studentMsg.message_id,
            });
          }
          sentMsgId = copyRes?.result?.message_id;

          if (sentMsgId) {
            const badgeRes = await api("sendMessage", {
              chat_id: activeGroup,
              text: `<i>by ${escapeHtml(userTag)} (<code>#id${sUserId}</code>)</i>`,
              parse_mode: "HTML",
              reply_to_message_id: sentMsgId,
            });
            if (badgeRes?.result?.message_id) {
              await storeSupMessage(badgeRes.result.message_id, sUserId, env);
            }
          }
        }
      }

      if (headerRes?.result?.message_id) {
        await storeSupMessage(headerRes.result.message_id, sUserId, env);
      }
      if (sentMsgId) {
        await storeSupMessage(sentMsgId, sUserId, env);
      }

      let alreadyAcked = memoryAcks.has(sUserId);
      if (!alreadyAcked && studentMsg) {
        memoryAcks.add(sUserId);
        setTimeout(() => memoryAcks.delete(sUserId), 60000);
        await api("sendMessage", {
          chat_id: chatId,
          text: "✅ Ваше повідомлення надіслано адміністратору розкладу. Очікуйте на відповідь!",
          reply_to_message_id: studentMsg.message_id,
        });
      }
    };

    const prefs = await getPrefs(userId);
    const BROADCAST_PASSWORD = env?.BROADCAST_PASSWORD;
    const isXmice = userId === ADMIN_USER_ID;

    // Check active direct chat session for admin in private chat
    if (isXmice) {
      const activeTargetId = await getActiveChat(chatId);
      if (activeTargetId) {
        const adminText = msg?.text ? msg.text.trim() : (msg?.caption ? msg.caption.trim() : "");
        if (adminText === "/stop" || adminText === "/close" || adminText === "/exit") {
          await deleteActiveChat(chatId);
          await sendPlain(chatId, "⏹ Режим прямого діалогу завершено.");
          return new Response("OK");
        }
        const handled = await handleAdminAction(adminText, msg, chatId);
        if (handled) return new Response("OK");

        const sendRes = await api("copyMessage", {
          chat_id: activeTargetId,
          from_chat_id: chatId,
          message_id: msg.message_id,
        });

        if (sendRes?.ok) {
          await api("setMessageReaction", {
            chat_id: chatId,
            message_id: msg.message_id,
            reaction: [{ type: "emoji", emoji: "👍" }],
          }).catch(() => null);
        } else {
          await sendPlain(chatId, `⚠️ Не вдалося надіслати до <code>#id${activeTargetId}</code>: ${escapeHtml(sendRes?.description || "помилка")}`);
        }
        return new Response("OK");
      }
    }

    if (!msg?.text) {
      if (isPrivate) {
        await forwardToSupport(msg, prefs);
      }
      return new Response("OK");
    }
    const text = msg.text.trim();

    if (isXmice) {
      const handled = await handleAdminAction(text, msg, chatId);
      if (handled) return new Response("OK");
    }

    if (text === "/donate" || text.startsWith("/start donate")) {
      const textIntro = "*⭐️ Підтримка розкладу ФЕП*\n\nОберіть кількість зірочок Telegram Stars для підтримки проєкту:";
      await send(chatId, textIntro, {
        inline_keyboard: [
          [
            { text: "☕ 1 Star", callback_data: "stars:1" },
            { text: "🍕 5 Stars", callback_data: "stars:5" },
          ],
          [
            { text: "🌟 15 Stars", callback_data: "stars:15" },
            { text: "👑 25 Stars", callback_data: "stars:25" },
          ],
          [
            { text: "📱 Відкрити на сайті", web_app: { url: SITE_URL } }
          ]
        ]
      });
      return new Response("OK");
    }










    const clearBroadcastState = async () => {
      const updated = { ...(prefs ?? {}) };
      delete updated.await_mes;
      await setPrefs(userId, updated);
    };

    if (text === "/mes") {
      if (!KV) { await sendPlain(chatId, "KV не налаштовано, розсилка недоступна."); return new Response("OK"); }
      if (isXmice) {
        await setPrefs(userId, { ...(prefs ?? {}), await_mes: "text" });
        await sendPlain(chatId, "📣 Адмін-доступ (@xmice): надішли текст повідомлення — його отримають усі користувачі бота.\n\n/cancel — скасувати");
        return new Response("OK");
      }
      await setPrefs(userId, { ...(prefs ?? {}), await_mes: "password" });
      await sendPlain(chatId, "🔐 Введи пароль для розсилки.\n\n/cancel — скасувати");
      return new Response("OK");
    }

    if (text === "/admin") {
      if (isXmice) {
        const adminHelp =
          `🔐 <b>Панель адміністратора (@xmice)</b>\n\n` +
          `⚡ <b>Керування чатом та користувачами:</b>\n` +
          `• <code>/users</code> — список останніх користувачів бота\n` +
          `• <code>/find &lt;запит&gt;</code> — пошук студента за ім'ям, юзернеймом або групою\n` +
          `• <code>/chat &lt;id або @username&gt;</code> — відкрити прямий діалог зі студентом\n` +
          `• <code>/send &lt;id або @username&gt; &lt;текст&gt;</code> — надіслати одне повідомлення\n` +
          `• <code>/stop</code> — завершити відкритий діалог\n` +
          `• <code>/mes</code> — розсилка повідомлення всім користувачам\n\n` +
          `Також ви можете відкрити додаток за кнопкою нижче 👇`;
        await api("sendMessage", {
          chat_id: chatId,
          text: adminHelp,
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [{ text: "⚡ Відкрити додаток", web_app: { url: SITE_URL } }]
            ]
          }
        });
        return new Response("OK");
      } else {
        await send(chatId, "⛔ У вас немає доступу до панелі адміністратора\\.", null);
        return new Response("OK");
      }
    }

    if (prefs?.await_mes) {
      if (text === "/cancel" || text.startsWith("/start")) {
        await clearBroadcastState();
        await sendPlain(chatId, "Розсилку скасовано.");
        return new Response("OK");
      }

      if (prefs.await_mes === "password") {
        await clearBroadcastState();
        if (!BROADCAST_PASSWORD || text !== BROADCAST_PASSWORD) {
          await sendPlain(chatId, "❌ Невірний пароль.");
          return new Response("OK");
        }
        await setPrefs(userId, { ...(prefs ?? {}), await_mes: "text" });
        await sendPlain(chatId, "✅ Пароль прийнято.\n\nНадішли текст повідомлення — його отримають усі користувачі бота.\n\n/cancel — скасувати");
        return new Response("OK");
      }

      if (prefs.await_mes === "text") {
        await clearBroadcastState();
        await sendPlain(chatId, "📣 Розсилка запущена, звіт надійде після завершення.");


        const job = broadcastToAll(text).then(
          (r) => sendPlain(chatId, `📣 Розсилку завершено.\n\n✅ Доставлено: ${r.sent}\n❌ Не доставлено: ${r.failed}\n👥 Всього: ${r.total}`),
          (e) => sendPlain(chatId, "❌ Помилка розсилки: " + (e?.message ?? e))
        );
        if (ctx?.waitUntil) ctx.waitUntil(job); else await job;
        return new Response("OK");
      }
    }

    // Helper to confirm and bind student account
    const confirmAccountLinking = async (linkCode) => {
      const uFirst = msg.from.first_name ?? "";
      const uLast = msg.from.last_name ?? "";
      const uUser = (msg.from.username ?? "").replace(/^@/, "");
      const uFull = [uFirst, uLast].filter(Boolean).join(" ") || (uUser ? `@${uUser}` : "Користувач");
      const uDisplay = uUser ? (uFull && uFull !== `@${uUser}` ? `${uFull} (@${uUser})` : `@${uUser}`) : uFull;
      const userData = {
        id:           String(msg.from.id),
        first_name:   uFirst,
        last_name:    uLast,
        username:     uUser,
        name:         uFull,
        full_name:    uFull,
        display_name: uDisplay,
        photo_url:    await signedAvatar(msg.from.id,env),
      };

      if (!await login.confirm(env.SYSTEM_DB,linkCode,userData)) {
        await sendPlain(chatId, "Код недійсний або вже використаний. Створи новий код на сайті.");
        return;
      }
      if (ctx?.waitUntil) ctx.waitUntil(saveUserToFirebase(msg.from));
      else saveUserToFirebase(msg.from).catch(() => {});

      const updated = { ...(prefs ?? {}) };
      delete updated.await_link_code;
      await setPrefs(userId, updated);

      await sendPlain(
        chatId,
        "✅ Готово! Акаунт прив'язано до сайту розкладу. Повернись у браузер — ти вже увійшов!",
        kb.main(updated)
      );
    };

    // Universal 6-digit auth code parser:
    // Handles: /start code_123456, /start 123456, code_123456, код 123456, код: 123456, 12 34 56, 123-456, 123456
    const extractCandidateCode = (rawText) => {
      if (!rawText) return null;
      const t = rawText.trim();
      const startMatch = t.match(/^\/start\s+(?:code_)?(\d{6})$/i);
      if (startMatch) return startMatch[1];
      const prefixMatch = t.match(/^(?:code_?|код[:\s]?)\s*(\d{6})$/i);
      if (prefixMatch) return prefixMatch[1];
      const cleaned = t.replace(/[\s\-_]/g, "");
      if (/^\d{6}$/.test(cleaned)) return cleaned;
      return null;
    };

    const candidateCode = extractCandidateCode(text);
    if (candidateCode && msg?.chat?.type === 'private') {
      await confirmAccountLinking(candidateCode);
      return new Response("OK");
    }

    // 3. Browser direct link: /start link_...
    if (text.startsWith("/start link_")) {
      if (msg?.chat?.type === 'private') {
        const uFirst = msg.from.first_name ?? "";
        const uLast = msg.from.last_name ?? "";
        const uUser = (msg.from.username ?? "").replace(/^@/, "");
        const uFull = [uFirst, uLast].filter(Boolean).join(" ") || (uUser ? `@${uUser}` : "Користувач");
        const uDisplay = uUser ? (uFull && uFull !== `@${uUser}` ? `${uFull} (@${uUser})` : `@${uUser}`) : uFull;
        const userData = {
          id:           String(msg.from.id),
          first_name:   uFirst,
          last_name:    uLast,
          username:     uUser,
          name:         uFull,
          full_name:    uFull,
          display_name: uDisplay,
          photo_url:    await signedAvatar(msg.from.id,env),
        };

        const linkToken = await login.link(env.SYSTEM_DB,userData);
        if (ctx?.waitUntil) ctx.waitUntil(saveUserToFirebase(msg.from));
        else saveUserToFirebase(msg.from).catch(() => {});

        const returnUrl = SITE_URL
          ? `${SITE_URL.replace(/\/$/, "")}?tg_token=${linkToken}`
          : null;

        const successText = returnUrl
          ? `✅ *Готово\\!* Telegram прив'язано до сайту розкладу\\.\n\n` +
            `👉 [Повернутись на сайт](${returnUrl})\n\n` +
            `_Посилання дійсне 10 хвилин_`
          : `✅ *Готово\\!* Telegram прив'язано\\.\n\n` +
            `Поверніться на сайт розкладу — він вже вас впізнає\\.`;

        await api("sendMessage", {
          chat_id: chatId,
          text: successText,
          parse_mode: "MarkdownV2",
          ...(returnUrl ? {
            reply_markup: {
              inline_keyboard: [[
                { text: "🌐 Повернутись на сайт", url: returnUrl }
              ]]
            }
          } : {})
        });
        return new Response("OK");
      }
    }


    if (text.startsWith("/start")) {
      const isParamGroup = text.includes("group") || text.includes("change");
      if (prefs?.group && prefs?.step === "done" && !isParamGroup) {
        await send(chatId, menuText(prefs), kb.main(prefs));
        return new Response("OK");
      }
      await setPrefs(userId, { step: "group", await_group: true });
      await send(chatId, ONBOARD.welcome(userName), null);
      return new Response("OK");
    }

    if (text === "/cancel" && prefs?.step === "done") {
      await send(chatId, menuText(prefs), kb.main(prefs));
      return new Response("OK");
    }

    if (prefs?.await_group) {
      if (text.startsWith("/")) {
        await send(chatId, ONBOARD.askGroup, null);
        return new Response("OK");
      }
      await handleGroupQuery(prefs, text);
      return new Response("OK");
    }

    // Smart group query detection (e.g. user typed "Феп-23", "ФЕП 12", "ПМІ-2")
    if (/^[а-яіїєґa-z]{2,5}[-\s]?\d{1,2}[а-яіїєґa-z]?$/i.test(text)) {
      let candidateOptions = [];
      try { candidateOptions = (await getSuggestionGroups(text)).slice(0, 12); } catch {}
      if (candidateOptions.length > 0) {
        await handleGroupQuery(prefs, text);
        return new Response("OK");
      }
    }

    if (!prefs?.step || prefs.step !== "done" || !prefs.group) {
      await setPrefs(userId, { ...(prefs ?? {}), step: "group", await_group: true });
      await send(chatId, ONBOARD.welcome(userName), null);
      return new Response("OK");
    }


    if (/^\/(today|tomorrow|week|nextweek|exams|ispyty)\b/.test(text)) {
      let info;
      try { info = await getInfoFor(userId, prefs); }
      catch { await send(chatId, SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
      let out;
      if (text.startsWith("/exams") || text.startsWith("/ispyty")) out = formatExams(today, info, prefs);
      else if (text.startsWith("/today"))         out = formatDay(today, info, prefs);
      else if (text.startsWith("/tomorrow"))      out = formatDay(tomorrow, info, prefs);
      else if (text.startsWith("/nextweek"))      out = formatWeek(addDays(mondayOf(today), 7), info, prefs);
      else                                        out = formatWeek(mondayOf(today), info, prefs);
      await send(chatId, out, kb.main(prefs));
      return new Response("OK");
    }

    if (/^(іспити|екзамени|сесія|розклад іспитів|мої іспити)$/i.test(text)) {
      let info;
      try { info = await getInfoFor(userId, prefs); }
      catch { await send(chatId, SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
      await send(chatId, formatExams(today, info, prefs), kb.main(prefs));
      return new Response("OK");
    }

    if (text === "/now" || /^(зараз|яка пара|яка зараз пара|наступна|наступна пара|зараз пара)$/i.test(text)) {
      let info;
      try { info = await getInfoFor(userId, prefs); }
      catch { await send(chatId, SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
      await send(chatId, formatNow(today, info, prefs), kb.nowKb());
      return new Response("OK");
    }

    if (text === "/grades" || text === "/bali" || /^(бали|мої бали|оцінки|успішність)$/i.test(text)) {
      const gradesData = await loadUserGrades(userId, prefs, false);
      if (!gradesData) {
        await send(chatId, NO_DEKANAT_CREDS_TEXT, kb.dekanatLoginPrompt());
        return new Response("OK");
      }

      await send(chatId, formatGrades(gradesData, prefs), kb.dekanat());
      return new Response("OK");
    }


    if (/^(сьогодні|пар[иі] на сьогодні|розклад на сьогодні)$/i.test(text)) {
      let info;
      try { info = await getInfoFor(userId, prefs); }
      catch { await send(chatId, SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
      await send(chatId, formatDay(today, info, prefs), kb.main(prefs));
      return new Response("OK");
    }

    if (/^(завтра|пар[иі] на завтра|розклад на завтра)$/i.test(text)) {
      let info;
      try { info = await getInfoFor(userId, prefs); }
      catch { await send(chatId, SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
      await send(chatId, formatDay(tomorrow, info, prefs), kb.main(prefs));
      return new Response("OK");
    }

    if (/^(тиждень|розклад на тиждень|цей тиждень)$/i.test(text)) {
      let info;
      try { info = await getInfoFor(userId, prefs); }
      catch { await send(chatId, SCHEDULE_ERROR, kb.main(prefs)); return new Response("OK"); }
      await send(chatId, formatWeek(mondayOf(today), info, prefs), kb.main(prefs));
      return new Response("OK");
    }

    if (text === "/menu" || /^(меню|головне меню)$/i.test(text)) {
      await send(chatId, menuText(prefs), kb.main(prefs));
      return new Response("OK");
    }

    if (text === "/help" || text === "/support") {
      await sendPlain(chatId, "💬 Напишіть сюди будь-яке запитання, відгук або надішліть фото чи голосове повідомлення — і адміністратор відповість вам прямо тут у чаті!");
      return new Response("OK");
    }

    if (text.startsWith("/help ") || text.startsWith("/support ")) {
      if (isPrivate) {
        await forwardToSupport(msg, prefs);
      }
      return new Response("OK");
    }

    if (isPrivate) {
      await forwardToSupport(msg, prefs);
    }
    return new Response("OK");
    } catch (err) {
      console.error("FATAL ERROR in bot update:", err);
      return new Response("OK");
    }
}

export { handleTelegramUpdate };
