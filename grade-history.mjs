import { globalSafeKvGet, globalSafeKvPut } from './kv.mjs';

function makeGradeKey(subject, category, date, value, occurrence = 1) {
  const normS = String(subject || '').toLowerCase().replace(/[^a-zа-яіїєґ0-9]/gi, '');
  const normC = String(category || '').toLowerCase().replace(/[^a-zа-яіїєґ0-9]/gi, '');
  const normD = String(date || '').trim();
  const normV = String(value || '').toLowerCase().trim();
  const base = `${normS}__${normC}__${normD}__${normV}`;
  return occurrence > 1 ? `${base}__${occurrence}` : base;
}

function buildSubjectGradeEntries(subject, grades) {
  const counts = new Map();
  const entries = [];
  for (const g of (grades || [])) {
    const baseKey = makeGradeKey(subject, g.category, g.date, g.value, 1);
    const occ = (counts.get(baseKey) || 0) + 1;
    counts.set(baseKey, occ);
    const fullKey = makeGradeKey(subject, g.category, g.date, g.value, occ);
    entries.push({ grade: g, key: fullKey, occurrence: occ });
  }
  return entries;
}

function collectAllGradeKeys(subjects) {
  const keys = new Set();
  for (const s of (subjects || [])) {
    for (const entry of buildSubjectGradeEntries(s.subject, s.grades)) {
      keys.add(entry.key);
    }
  }
  return keys;
}

function getGradesFingerprint(data) {
  if (!data) return '';
  const abs = data.totalAbsences ?? 0;
  const avg = data.average || '';
  const list = [];
  for (const s of (data.subjects || [])) {
    const sName = String(s.subject || '').trim();
    const sTotal = s.total ?? '';
    const gList = (s.grades || []).map(g => `${g.category || ''}:${g.date || ''}:${g.value || ''}`).join(',');
    list.push(`${sName}(${sTotal})=[${gList}]`);
  }
  // Repeated manual refreshes on the same day should not cost a KV write each.
  const plan = data.studyPlan;
  const revision = plan ? [plan.year, plan.semester, Math.floor(plan.checkedAt / 86400000), plan.subjects] : null;
  return `${JSON.stringify(revision)}|${abs}|${avg}|${list.join(';')}`;
}

function parseGradeDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const parts = dateStr.trim().split('.');
  if (parts.length < 2) return null;
  const day = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10);
  if (isNaN(day) || isNaN(month) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const now = new Date();
  let year = now.getFullYear();
  if (parts.length >= 3 && parts[2]) {
    year = parts[2].length === 2 ? 2000 + parseInt(parts[2], 10) : parseInt(parts[2], 10);
  } else {
    const curMonth = now.getMonth() + 1;
    if (curMonth >= 8) {
      year = month >= 8 ? now.getFullYear() : now.getFullYear() + 1;
    } else {
      year = month >= 8 ? now.getFullYear() - 1 : now.getFullYear();
    }
  }
  return new Date(year, month - 1, day);
}

function isGradeTooOld(dateStr, maxDays = 180) {
  const d = parseGradeDate(dateStr);
  if (!d) return false;
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  return diffMs > (maxDays * 86400 * 1000);
}

async function getUserKnownGradeKeys(kv, userId) {
  if (!kv || !userId) return new Set();
  try {
    const raw = await globalSafeKvGet(kv, `dekanat_known_grades:${userId}`);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr);
    }
  } catch (e) { if (kv.isStudentKey) throw e; }
  return new Set();
}

async function saveUserKnownGradeKeys(kv, userId, keysSet) {
  if (!kv || !userId || !keysSet) return;
  try {
    const arr = Array.from(keysSet).slice(-600);
    await globalSafeKvPut(kv, `dekanat_known_grades:${userId}`, JSON.stringify(arr), { expirationTtl: 180 * 86400 });
  } catch (e) { if (kv.isStudentKey) throw e; }
}

function findNewGrades(oldSubjects, newSubjects, knownKeysSet = null, maxAgeDays = 180) {
  const newItems = [];
  const oldGradeKeys = new Set(knownKeysSet ? Array.from(knownKeysSet) : []);
  const seenNewKeys = new Set();

  for (const s of oldSubjects || []) {
    for (const entry of buildSubjectGradeEntries(s.subject, s.grades)) {
      oldGradeKeys.add(entry.key);
    }
  }

  for (const s of newSubjects || []) {
    for (const entry of buildSubjectGradeEntries(s.subject, s.grades)) {
      const { grade: g, key, occurrence } = entry;
      if (!oldGradeKeys.has(key) && !seenNewKeys.has(key)) {
        seenNewKeys.add(key);

        if (g.date && isGradeTooOld(g.date, maxAgeDays)) {
          console.log(`[findNewGrades] Suppressing ancient grade alert: ${s.subject} ${g.value} on ${g.date}`);
          continue;
        }

        newItems.push({
          subject: s.subject,
          teacher: s.teacher,
          category: g.category,
          categoryLabel: g.categoryLabel || g.category,
          date: g.date,
          value: g.value,
          occurrence,
          gradeKey: key,
          isAbsence: !!(g.isAbsence || g.value === 'Н' || g.value === 'н'),
          total: s.total
        });
      }
    }
  }

  return newItems;
}

export { isGradeTooOld, makeGradeKey, collectAllGradeKeys, saveUserKnownGradeKeys, getUserKnownGradeKeys, findNewGrades, getGradesFingerprint };
