import { stripTags } from './grades-parser.mjs';
import { win1251Decoder, encodeForm } from './dekanat-encoding.mjs';
import { CORS_HEADERS, json } from './http.mjs';
import { memoryScheduleCache } from './worker-cache.mjs';
import { checkKvBlocked, globalSafeKvGet, globalSafeKvPut } from './kv.mjs';

const DEKANAT = 'https://dekanat.lnu.edu.ua/cgi-bin/timetable.cgi';

function formatDate(date) {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${date.getFullYear()}`;
}

function getKyivDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function getTwoWeekRange() {
  const kp = getKyivDateParts();
  const start = new Date(kp.year, kp.month - 1, kp.day);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const end = new Date(start);
  end.setDate(start.getDate() + 13);
  return { sdate: formatDate(start), edate: formatDate(end) };
}

function firstMatch(html, regex) {
  const m = html.match(regex);
  return m ? stripTags(m[1]) : null;
}

function parseLessonCell(cellHtml) {
  const lessons = [];
  for (const chunk of cellHtml.split(/<br>\s*<br>/i)) {
    const subject = firstMatch(chunk, /<span class="(?:p_name|wish_gr[^"]*)">([\s\S]*?)<\/span>/);
    if (!subject) continue;

    const groupInfo = firstMatch(chunk, /<span class="(?:gr2_name|gr_name)">([\s\S]*?)<\/span>/);
    const subgroupMatch = groupInfo && groupInfo.match(/підгр\.\s*(\d+)/i);

    lessons.push({
      subject,
      type: firstMatch(chunk, /<span class="p_type_name">([\s\S]*?)<\/span>/),
      teacher: firstMatch(chunk, /<span class="t_name">([\s\S]*?)<\/span>/),
      room: firstMatch(chunk, /<span class="room_name">([\s\S]*?)<\/span>/),
      subgroup: subgroupMatch ? Number(subgroupMatch[1]) : null,
      groupInfo: groupInfo || null,
    });
  }
  return lessons;
}

function parseScheduleHtml(html) {
  const header = html.match(/Розклад (?:групи|викладача)?\s*<a[^>]*>([^<]+)<\/a>[\s\S]{0,30}?з\s*([\d.]+)\s*по\s*([\d.]+)/i);
  const days = [];

  const dayRegex = /<h4>(\d{2}\.\d{2}\.\d{4})\s*<small>([^<]*)<\/small><\/h4>[\s\S]*?<table[^>]*>([\s\S]*?)<\/table>/g;
  let dayMatch;
  while ((dayMatch = dayRegex.exec(html)) !== null) {
    const [, date, weekday, tableHtml] = dayMatch;
    const slots = [];

    const rowRegex = /<tr>\s*<td>(\d+)<\/td>\s*<td>(\d{2}:\d{2})<br>(\d{2}:\d{2})<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/g;
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableHtml)) !== null) {
      const [, number, start, end, cell] = rowMatch;
      slots.push({ number: Number(number), start, end, lessons: parseLessonCell(cell) });
    }

    days.push({ date, weekday: weekday.trim(), slots });
  }

  return {
    group: header ? header[1].trim() : null,
    from: header ? header[2] : null,
    to: header ? header[3] : null,
    days,
  };
}

async function fetchWin1251(url, init = {}, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error(`dekanat responded ${response.status}`);
    return win1251Decoder.decode(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function getSuggestionGroups(title) {
  try {
    const query = new URLSearchParams({ n: 701, lev: 142, faculty: 0, course: 0, query: title }).toString();
    const raw = await fetchWin1251(`${DEKANAT}?${query}`, {}, 5000);
    const json = JSON.parse(raw);
    return json.suggestions || [];
  } catch (e) {
    console.warn('getSuggestionGroups warning:', e.message);
    return [];
  }
}

async function getSuggestionTeachers(queryStr) {
  try {
    const query = new URLSearchParams({ n: 701, lev: 141, faculty: 0, course: 0, query: queryStr }).toString();
    const raw = await fetchWin1251(`${DEKANAT}?${query}`, {}, 5000);
    const parsed = JSON.parse(raw);
    return parsed.suggestions || [];
  } catch (e) {
    console.warn('getSuggestionTeachers warning:', e.message);
    return [];
  }
}

function stripAcademicRank(raw) {
  return String(raw || '')
    .replace(/^(?:старший\s+викладач|ст\.\s*викл\.|професор|проф\.|доцент|доц\.|асистент|ас\.|викладач|викл\.)\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveFullTeacherName(rawTeacher) {
  const cleaned = stripAcademicRank(rawTeacher);
  if (!cleaned) return '';
  const parts = cleaned.split(/[\s.]+/).filter(Boolean);
  // Already full 3-word name without single-letter initials
  if (parts.length >= 3 && parts[1].length > 1 && parts[2].length > 1) {
    return `${parts[0]} ${parts[1]} ${parts[2]}`;
  }
  const surname = parts[0];
  if (!surname || surname.length < 2) return cleaned;
  const candidates = await getSuggestionTeachers(surname);
  if (!candidates.length) return cleaned;
  const exactSurname = candidates.filter(c => c.toLowerCase().startsWith(surname.toLowerCase() + ' '));
  const pool = exactSurname.length ? exactSurname : candidates;
  if (parts.length >= 2) {
    const init1 = parts[1][0]?.toUpperCase() || '';
    const init2 = parts[2]?.[0]?.toUpperCase() || '';
    const matched = pool.find(c => {
      const cp = c.trim().split(/\s+/);
      if (init1 && (!cp[1] || cp[1][0].toUpperCase() !== init1)) return false;
      if (init2 && (!cp[2] || cp[2][0].toUpperCase() !== init2)) return false;
      return true;
    });
    if (matched) return matched;
  }
  return pool[0] || cleaned;
}

async function getTeacherSchedule(teacherFullName, range) {
  const body = encodeForm({ teacher: teacherFullName, sdate: range.sdate, edate: range.edate, n: 700 });
  const html = await fetchWin1251(`${DEKANAT}?n=700`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const parsed = parseScheduleHtml(html);
  return {
    teacher: parsed.group || teacherFullName,
    from: parsed.from,
    to: parsed.to,
    days: parsed.days,
  };
}

function escapeIcsText(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function buildIcsCalendar(groupName, schedule, subFilter = 'all', engFilter = 'all') {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Rozklad LNU//Schedule Mini App//UK',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText('Розклад ' + groupName)}`,
    'X-WR-TIMEZONE:Europe/Kyiv',
    'REFRESH-INTERVAL;VALUE=DURATION:PT6H',
    'X-PUBLISHED-TTL:PT6H',
  ];
  const dtStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const typeMap = { 'Л': 'Лекція', 'Лаб': 'Лабораторна', 'ПрС': 'Практична', 'Сем': 'Семінар', 'Конс': 'Консультація', 'Екз': 'Екзамен', 'Зал': 'Залік' };

  for (const day of (schedule?.days || [])) {
    const [dd, mm, yyyy] = String(day.date || '').split('.');
    if (!dd || !mm || !yyyy) continue;
    for (const slot of (day.slots || [])) {
      const startClean = String(slot.start || '').replace(':', '');
      const endClean = String(slot.end || '').replace(':', '');
      if (startClean.length !== 4 || endClean.length !== 4) continue;
      for (let idx = 0; idx < (slot.lessons || []).length; idx++) {
        const l = slot.lessons[idx];
        if (subFilter !== 'all' && l.subgroup && String(l.subgroup) !== String(subFilter)) continue;
        const isCollective = /збірна/i.test(l.groupInfo || '');
        const isEng = isCollective && /іноземн|англійськ/i.test(l.subject || '');
        if (isEng && engFilter && engFilter !== 'all' && l.teacher && l.teacher !== engFilter) continue;

        const tLabel = typeMap[l.type] || l.type || '';
        const summary = tLabel ? `[${tLabel}] ${l.subject}` : l.subject;
        const descParts = [];
        if (l.teacher) descParts.push(`Викладач: ${l.teacher}`);
        if (l.subgroup) descParts.push(`Підгрупа: ${l.subgroup}`);
        if (l.groupInfo) descParts.push(`Група: ${l.groupInfo}`);
        const uid = `lnu-${yyyy}${mm}${dd}-${slot.number}-${idx}-${encodeURIComponent(groupName)}@sitetg`;

        lines.push(
          'BEGIN:VEVENT',
          `UID:${uid}`,
          `DTSTAMP:${dtStamp}`,
          `DTSTART;TZID=Europe/Kyiv:${yyyy}${mm}${dd}T${startClean}00`,
          `DTEND;TZID=Europe/Kyiv:${yyyy}${mm}${dd}T${endClean}00`,
          `SUMMARY:${escapeIcsText(summary)}`,
          ...(l.room ? [`LOCATION:${escapeIcsText(l.room)}`] : []),
          ...(descParts.length ? [`DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`] : []),
          'BEGIN:VALARM',
          'TRIGGER:-PT10M',
          'ACTION:DISPLAY',
          `DESCRIPTION:${escapeIcsText('Через 10 хв: ' + summary)}`,
          'END:VALARM',
          'END:VEVENT'
        );
      }
    }
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

async function getSchedule(group, range) {
  const body = encodeForm({ group, sdate: range.sdate, edate: range.edate, n: 700 });
  const html = await fetchWin1251(`${DEKANAT}?n=700`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  return parseScheduleHtml(html);
}

// ─── WINTER EXAM SESSION 2026–2027 & WINTER HOLIDAYS ENGINE ─────────────────
const EXAM_SESSION_START_ISO = '2026-12-19';
const EXAM_SESSION_DEFAULT_END_ISO = '2027-01-10';
const WINTER_BREAK_END_ISO = '2027-02-07';
const SECOND_SEMESTER_START_ISO = '2027-02-08';

// Official exam schedule for all 53 Bachelor groups of the Faculty of Electronics & Computer Technologies
// Format: [isoDate, startTime, subject, teacher, room]
const EXAMS_2026_WINTER = {
  // 1 КУРС
  'феі11': [
    ['2026-12-19', '09:00', "Основи організації комп'ютерних систем", 'проф. Бордун О.М.', 'ауд. 2/Б'],
    ['2026-12-23', '09:00', 'Вища математика', 'доц. Жумік О.В.', 'ауд. 129/Т'],
    ['2027-01-05', '09:00', 'Алгоритмізація та програмування', 'доц. Хвищун І.О.', 'к.к. № 6/Т'],
    ['2027-01-09', '09:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
  ],
  'феі12': [
    ['2026-12-19', '09:00', 'Вища математика', 'доц. Жумік О.В.', 'ауд. 129/Т'],
    ['2027-01-02', '09:00', "Основи організації комп'ютерних систем", 'проф. Бордун О.М.', 'ауд. 2/Б'],
    ['2027-01-06', '09:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
    ['2027-01-09', '09:00', 'Алгоритмізація та програмування', 'доц. Хвищун І.О.', 'к.к. № 6/Т'],
  ],
  'феі13': [
    ['2026-12-21', '09:00', 'Вища математика', 'доц. Жумік О.В.', 'ауд. 129/Т'],
    ['2027-01-02', '09:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
    ['2027-01-06', '09:00', 'Алгоритмізація та програмування', 'доц. Хвищун І.О.', 'к.к. № 6/Т'],
    ['2027-01-09', '09:00', "Основи організації комп'ютерних систем", 'проф. Бордун О.М.', 'ауд. 2/Б'],
  ],
  'феі14': [
    ['2026-12-21', '09:00', 'Алгоритмізація та програмування', 'доц. Хвищун І.О.', 'к.к. № 6/Т'],
    ['2027-01-02', '09:00', 'Вища математика', 'доц. Цаповська Ж.Я.', 'ауд. 1/Б'],
    ['2027-01-05', '09:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
    ['2027-01-08', '09:00', "Основи організації комп'ютерних систем", 'проф. Бордун О.М.', 'ауд. 2/Б'],
  ],
  'феі15': [
    ['2026-12-19', '09:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
    ['2026-12-23', '09:00', 'Вища математика', 'доц. Цаповська Ж.Я.', 'ауд. 2/Б'],
    ['2027-01-06', '09:00', "Основи організації комп'ютерних систем", 'проф. Бордун О.М.', 'ауд. 2/Б'],
    ['2027-01-09', '14:00', 'Алгоритмізація та програмування', 'доц. Хвищун І.О.', 'к.к. № 6/Т'],
  ],
  'феі16': [
    ['2026-12-19', '09:00', 'Алгоритмізація та програмування', 'доц. Хвищун І.О.', 'к.к. № 6/Т'],
    ['2026-12-23', '09:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
    ['2027-01-06', '09:00', 'Вища математика', 'доц. Цаповська Ж.Я.', 'ауд. 1/Б'],
    ['2027-01-09', '14:00', "Основи організації комп'ютерних систем", 'проф. Бордун О.М.', 'ауд. 2/Б'],
  ],
  'фел11': [
    ['2026-12-21', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-04', '09:00', 'Фізичні основи електроніки', 'проф. Бордун О.М.', 'ауд. 2/Б'],
    ['2027-01-08', '09:00', "Архітектура комп'ютерів і програмування", 'доц. Слободзян Д.П.', 'ауд. 122/Т'],
  ],
  'фел12': [
    ['2026-12-22', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-05', '09:00', 'Фізичні основи електроніки', 'проф. Бордун О.М.', 'ауд. 2/Б'],
    ['2027-01-09', '09:00', "Архітектура комп'ютерів і програмування", 'доц. Слободзян Д.П.', 'ауд. 122/Т'],
  ],
  'фем11': [
    ['2026-12-21', '09:00', 'Загальна фізика', 'проф. Бордун О.М.', 'ауд. 2/Б'],
    ['2027-01-04', '09:00', 'Вища математика', 'доц. Цаповська Ж.Я.', 'ауд. 1/Б'],
    ['2027-01-08', '09:00', 'Програмування', 'доц. Лис Р.М.', 'к.к. № 12/Т'],
  ],
  'фем12': [
    ['2026-12-23', '09:00', 'Загальна фізика', 'проф. Бордун О.М.', 'ауд. 3/Б'],
    ['2027-01-05', '09:00', 'Вища математика', 'доц. Цаповська Ж.Я.', 'ауд. 1/Б'],
    ['2027-01-09', '09:00', 'Програмування', 'доц. Лис Р.М.', 'к.к. № 12/Т'],
  ],
  'фес11': [
    ['2026-12-19', '09:00', 'Програмування', 'ас. Паранчук Р.Я.', 'к.к. 313/Т'],
    ['2026-12-23', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-05', '09:00', "Архітектура комп'ютерів", 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2027-01-09', '14:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
  ],
  'фес12': [
    ['2026-12-21', '09:00', 'Програмування', 'ас. Паранчук Р.Я.', 'к.к. № 4/Т'],
    ['2027-01-02', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-05', '14:00', 'Дискретна математика', 'доц. Вельгош С.Р.', 'к.к. № 4/Т'],
    ['2027-01-09', '09:00', "Архітектура комп'ютерів", 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
  ],
  'феп11': [
    ['2026-12-19', '09:00', "Архітектура комп'ютерів та комп'ютерна електроніка", 'проф. Коман Б.П.', 'к.к. № 9/Б'],
    ['2026-12-23', '09:00', 'Основи інженерії програмного забезпечення', 'доц. Мисюк Р.В.', 'к.к. № 8/Б'],
    ['2027-01-05', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-09', '09:00', 'Основи програмування', 'проф. Крупич О.М.', 'ауд. 128/Т'],
  ],
  'феп12': [
    ['2026-12-21', '09:00', "Архітектура комп'ютерів та комп'ютерна електроніка", 'проф. Коман Б.П.', 'к.к. № 9/Б'],
    ['2027-01-02', '09:00', 'Основи програмування', 'проф. Крупич О.М.', 'к.к. № 13/Т'],
    ['2027-01-06', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-10', '09:00', 'Основи інженерії програмного забезпечення', 'доц. Мисюк Р.В.', 'к.к. № 11/Б'],
  ],
  'феп13': [
    ['2026-12-19', '09:00', 'Основи інженерії програмного забезпечення', 'доц. Мисюк Р.В.', 'к.к. № 5/Б'],
    ['2026-12-22', '09:00', "Архітектура комп'ютерів та комп'ютерна електроніка", 'проф. Коман Б.П.', 'к.к. № 9/Б'],
    ['2027-01-04', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
    ['2027-01-08', '09:00', 'Основи програмування', 'проф. Крупич О.М.', 'к.к. № 13/Т'],
  ],
  'феп14': [
    ['2026-12-19', '09:00', 'Основи програмування', 'проф. Крупич О.М.', 'ауд. 406/Т'],
    ['2026-12-23', '09:00', "Архітектура комп'ютерів та комп'ютерна електроніка", 'проф. Коман Б.П.', 'к.к. № 9/Б'],
    ['2027-01-04', '09:00', 'Основи інженерії програмного забезпечення', 'доц. Мисюк Р.В.', 'к.к. № 11/Б'],
    ['2027-01-08', '09:00', 'Вища математика', 'доц. Зеліско Г.В.', 'ауд. 128/Т'],
  ],
  // 2 КУРС
  'феі21': [
    ['2026-12-22', '09:00', 'Організація баз даних та знань', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
    ['2027-01-07', '09:00', 'Веб програмування на стороні сервера', 'ас. Чмихало О.С.', 'к.к. № 5/Б'],
  ],
  'феі22': [
    ['2026-12-23', '09:00', 'Веб програмування на стороні сервера', 'ас. Чмихало О.С.', 'к.к. № 5/Б'],
    ['2027-01-08', '09:00', 'Організація баз даних та знань', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
  ],
  'феі23': [
    ['2026-12-21', '09:00', 'Організація баз даних та знань', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
    ['2027-01-09', '09:00', 'Веб програмування на стороні сервера', 'ас. Чмихало О.С.', 'к.к. № 5/Б'],
  ],
  'феі24': [
    ['2027-01-02', '09:00', 'Організація баз даних та знань', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
    ['2027-01-08', '09:00', 'Веб програмування на стороні сервера', 'ас. Чмихало О.С.', 'к.к. № 5/Б'],
  ],
  'феі25': [
    ['2026-12-22', '09:00', 'Веб програмування на стороні сервера', 'ас. Чмихало О.С.', 'к.к. № 5/Б'],
    ['2027-01-07', '09:00', 'Організація баз даних та знань', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
  ],
  'феп21': [
    ['2026-12-19', '09:00', 'Бази даних', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
    ['2027-01-02', '09:00', 'Вища математика', 'доц. Жумік О.В.', 'ауд. 406/Т'],
    ['2027-01-07', '09:00', 'Алгоритми і структури даних', 'доц. Середницька Х.І.', 'к.к. № 12/Т'],
  ],
  'феп22': [
    ['2026-12-19', '09:00', 'Алгоритми і структури даних', 'доц. Середницька Х.І.', 'к.к. № 12/Т'],
    ['2027-01-02', '14:00', 'Бази даних', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
    ['2027-01-06', '09:00', 'Вища математика', 'доц. Жумік О.В.', 'ауд. 406/Т'],
  ],
  'феп23': [
    ['2026-12-22', '09:00', 'Алгоритми і структури даних', 'доц. Середницька Х.І.', 'к.к. № 12/Т'],
    ['2027-01-05', '09:00', 'Вища математика', 'доц. Жумік О.В.', 'ауд. 406/Т'],
    ['2027-01-09', '09:00', 'Бази даних', 'ас. Гусак О.В.', 'к.к. № 8/Б'],
  ],
  'фем21': [
    ['2026-12-21', '09:00', 'ТІМС', 'доц. Васильків І.М.', 'ауд. 407/Т'],
    ['2027-01-04', '09:00', 'Електротехніка', 'доц. Матвіїшин І.М.', 'ауд. 406/Т'],
    ['2027-01-08', '09:00', 'Основи аналітичних систем', 'проф. Демків Т.М.', 'ауд. 3/Б'],
  ],
  'фел21': [
    ['2026-12-21', '09:00', 'Напівпровідникова електроніка', 'проф. Галій П.В.', 'ауд. 5/Б'],
    ['2027-01-04', '09:00', 'Алгоритми і типи даних', 'доц. Бігдай В.Г.', 'ауд. 4/Б'],
    ['2027-01-09', '09:00', 'ТІМС', 'доц. Васильків І.М.', 'ауд. 407/Т'],
  ],
  'фес21': [
    ['2026-12-22', '09:00', 'ТІМС', 'доц. Васильків І.М.', 'ауд. 407/Т'],
    ['2027-01-07', '09:00', 'Цифрова обробка інформації', 'доц. Фургала Ю.М.', 'ауд. 204/Б'],
  ],
  // 3 КУРС
  'феі31': [
    ['2026-12-19', '09:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
    ['2026-12-22', '09:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'к.к. № 6/Т'],
    ['2027-01-03', '09:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2027-01-06', '09:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-09', '09:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
  ],
  'феі32': [
    ['2026-12-19', '09:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'ауд. 130/Т'],
    ['2026-12-22', '09:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
    ['2027-01-03', '09:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
    ['2027-01-06', '09:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2027-01-09', '09:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
  ],
  'феі33': [
    ['2026-12-19', '09:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2026-12-22', '09:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
    ['2027-01-03', '09:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
    ['2027-01-06', '09:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'к.к. № 313/Т'],
    ['2027-01-09', '14:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
  ],
  'феі34': [
    ['2026-12-19', '14:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2026-12-23', '09:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-03', '09:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'к.к. № 6/Т'],
    ['2027-01-06', '14:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
    ['2027-01-09', '09:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
  ],
  'феі35': [
    ['2026-12-19', '09:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2026-12-22', '14:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
    ['2027-01-03', '09:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-06', '09:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
    ['2027-01-09', '09:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'к.к. 313/Т'],
  ],
  'феі36': [
    ['2026-12-19', '14:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
    ['2026-12-23', '09:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'к.к. № 6/Т'],
    ['2027-01-03', '14:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2027-01-06', '14:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-09', '14:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
  ],
  'феі37': [
    ['2026-12-19', '14:00', 'Крос-платформне програмування', 'ас. Калинчук Т.В.', 'ауд. 130/Т'],
    ['2026-12-23', '09:00', 'Мікропроцесорна техніка', 'ас. Миронюк Д.М.', 'к.к. № 1/Т'],
    ['2027-01-03', '14:00', 'Технології захисту інформації', 'проф. Монастирський Л.С.', 'к.к. № 10/Б'],
    ['2027-01-06', '14:00', 'Теорія прийняття рішень', 'доц. Катеринчук І.М.', 'к.к. № 13/Т'],
    ['2027-01-09', '14:00', 'Розробка та проектування інформаційних систем', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
  ],
  'феп31': [
    ['2026-12-21', '14:00', 'Методи та технології обчислень', 'доц. Мисюк Р.В.', 'к.к. № 11/Б'],
    ['2027-01-04', '09:00', 'Цифрова обробка інформації', 'проф. Половинко І.І.', 'ауд. 129/Т'],
    ['2027-01-09', '09:00', 'Методи та технології інженерії даних', 'доц. Демків Л.С.', 'ауд. 204/Б'],
  ],
  'феп32': [
    ['2026-12-22', '14:00', 'Методи та технології обчислень', 'доц. Мисюк Р.В.', 'к.к. № 11/Б'],
    ['2027-01-04', '09:00', 'Методи та технології інженерії даних', 'доц. Демків Л.С.', 'ауд. 5/Б'],
    ['2027-01-08', '09:00', 'Цифрова обробка інформації', 'проф. Половинко І.І.', 'ауд. 129/Т'],
  ],
  'феп33': [
    ['2026-12-19', '09:00', 'Цифрова обробка інформації', 'проф. Половинко І.І.', 'ауд. 128/Т'],
    ['2026-12-23', '14:00', 'Методи та технології обчислень', 'доц. Мисюк Р.В.', 'к.к. № 8/Б'],
    ['2027-01-08', '09:00', 'Методи та технології інженерії даних', 'доц. Демків Л.С.', 'ауд. 204/Б'],
  ],
  'феп34': [
    ['2026-12-21', '09:00', 'Програмування з використанням технологій GP GPU', 'ас. Парубочий В.О.', 'ауд. 204/Б'],
    ['2027-01-04', '14:00', 'Методи та технології обчислень', 'доц. Мисюк Р.В.', 'к.к. № 11/Б'],
    ['2027-01-08', '09:00', 'Архітектура ПЗ (ч.1)', 'ас. Прокопів Р.В.', 'к.к. № 14/Б'],
  ],
  'фем31': [
    ['2026-12-22', '09:00', 'Фізична електроніка', 'доц. Бігун Р.І.', 'ауд. 3/Б'],
    ['2027-01-05', '09:00', 'Теорія електромагнітного поля', 'проф. Лучечко А.П.', 'ауд. 407/Т'],
    ['2027-01-09', '14:00', 'Мікропроцесорна техніка', 'доц. Рабик В.Г.', 'к.к. № 1/Т'],
  ],
  'фел31': [
    ['2026-12-21', '09:00', 'Аналогова та цифрова схемотехніка', 'доц. Максимич В.М.', 'к.к. 106/Б'],
    ['2027-01-04', '09:00', 'Електромеханічні системи автоматизації', 'доц. Кушлик М.О.', 'ауд. 407/Т'],
    ['2027-01-08', '14:00', 'Цифрова обробка сигналів', 'доц. Слободзян Д.П.', 'ауд. 130/Т'],
  ],
  'фес31': [
    ['2026-12-21', '09:00', 'Вебтехнології', 'ас. Жишкович А.В.', 'ауд. 3/Б'],
    ['2027-01-04', '09:00', 'Основи паралельних і розподілених обчислень', 'доц. Шувар Р.Я.', 'ауд. 204/Б'],
    ['2027-01-09', '09:00', "Комп'ютерна лінгвістика", 'проф. Кушнір О.С.', 'ауд. 213/Т'],
  ],
  // 4 КУРС
  'фел41': [
    ['2026-12-19', '09:00', 'Фізичні методи контролю параметрів матеріалів електроніки', 'доц. Кофлюк І.М.', 'ауд. 3/Б'],
    ['2027-01-02', '09:00', 'САПР в електроніці', 'доц. Кухарський І.Й.', 'ауд. 3/Б'],
    ['2027-01-08', '09:00', 'Прилади і пристрої квантової електроніки', 'доц. Костик Л.В.', 'ауд. 413/Т'],
  ],
  'фем41': [
    ['2026-12-23', '09:00', 'Моделювання процесів та систем', 'проф. Лучечко А.П.', 'ауд. 407/Т'],
    ['2027-01-05', '09:00', 'Твердотільна електроніка', 'проф. Павлик Б.В.', 'ауд. 130/Т'],
    ['2027-01-09', '09:00', 'Оптоелектроніка', 'доц. Корчак Ю.М.', 'ауд. 130/Т'],
  ],
  'фес41': [
    ['2026-12-22', '09:00', 'Управління ІТ проектами (Менеджмент)', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-05', '09:00', 'Системи нечіткої логіки', 'проф. Оленич І.Б.', 'к.к. № 10/Б'],
    ['2027-01-08', '09:00', 'Теорія прийняття рішень', 'доц. Куньо І.М.', 'к.к. № 7/Т'],
  ],
  'феп41': [
    ['2026-12-21', '09:00', 'Управління ІТ проектами', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-04', '09:00', 'Програмування вбудованих та конфігурованих систем', 'доц. Калівошка Б.М.', 'ауд. 313/Т'],
    ['2027-01-08', '14:00', 'Операційні системи реального часу', 'доц. Павлик М.Р.', 'к.к. № 14/Б'],
  ],
  'феп42': [
    ['2026-12-19', '09:00', 'Програмування вбудованих та конфігурованих систем', 'доц. Калівошка Б.М.', 'ауд. 407/Т'],
    ['2027-01-02', '09:00', 'Управління ІТ проектами', 'доц. Ненчук Т.М.', 'к.к. № 11/Б'],
    ['2027-01-09', '09:00', 'Операційні системи реального часу', 'доц. Павлик М.Р.', 'к.к. № 14/Б'],
  ],
  'феп43': [
    ['2026-12-19', '09:00', 'DevOps', 'доц. Рабощ Р.В.', 'к.к. № 14/Б'],
    ['2027-01-02', '09:00', "Хмарний комп'ютинг", 'ас. Ляшкевич М.Ю.', 'к.к. № 9/Б'],
    ['2027-01-08', '09:00', 'Життєвий цикл ПЗ. Управління ІТ проектами', 'доц. Франів В.А.', 'ауд. 213/Т'],
  ],
  'феі41': [
    ['2026-12-21', '09:00', 'Системи штучного інтелекту', 'доц. Грабовський В.А.', 'ауд. 122/Т'],
    ['2027-01-07', '09:00', 'Інновації та підприємництво в ІТ галузі', 'доц. Катерняк І.Б.', 'ауд. 128/Т'],
  ],
  'феі42': [
    ['2026-12-21', '09:00', 'Інновації та підприємництво в ІТ галузі', 'доц. Катерняк І.Б.', 'ауд. 130/Т'],
    ['2027-01-07', '09:00', 'Системи штучного інтелекту', 'доц. Грабовський В.А.', 'ауд. 122/Т'],
  ],
  'феі43': [
    ['2026-12-22', '09:00', 'Системи штучного інтелекту', 'доц. Грабовський В.А.', 'ауд. 122/Т'],
    ['2027-01-08', '09:00', 'Інновації та підприємництво в ІТ галузі', 'доц. Катерняк І.Б.', 'ауд. 406/Т'],
  ],
  'феі44': [
    ['2026-12-22', '09:00', 'Інновації та підприємництво в ІТ галузі', 'доц. Катерняк І.Б.', 'ауд. 130/Т'],
    ['2027-01-08', '09:00', 'Системи штучного інтелекту', 'доц. Грабовський В.А.', 'ауд. 130/Т'],
  ],
  'феі45': [
    ['2026-12-23', '09:00', 'Системи штучного інтелекту', 'доц. Грабовський В.А.', 'ауд. 122/Т'],
    ['2027-01-09', '14:00', 'Інновації та підприємництво в ІТ галузі', 'доц. Катерняк І.Б.', 'ауд. 128/Т'],
  ],
  'феі46': [
    ['2026-12-23', '09:00', 'Інновації та підприємництво в ІТ галузі', 'доц. Катерняк І.Б.', 'ауд. 130/Т'],
    ['2027-01-08', '14:00', 'Системи штучного інтелекту', 'доц. Грабовський В.А.', 'ауд. 129/Т'],
  ],
};

function normExamGroupKey(rawGroup) {
  let s = String(rawGroup || '').trim().toLowerCase().replace(/[\s\-_]+/g, '');
  if (!s) return '';
  s = s
    .replace(/^fep(\d+)([sc]?)$/, 'феп$1с')
    .replace(/^fei(\d+)([sc]?)$/, 'феі$1с')
    .replace(/^fel(\d+)([sc]?)$/, 'фел$1с')
    .replace(/^fem(\d+)([sc]?)$/, 'фем$1с')
    .replace(/^fes(\d+)([sc]?)$/, 'фес$1с');
  const latToCyr = { a: 'а', c: 'с', e: 'е', i: 'і', m: 'м', o: 'о', x: 'х' };
  s = s.replace(/[aceimox]/g, ch => latToCyr[ch] || ch);
  const m = s.match(/^([а-яіїєґ]+\d+)с$/u);
  if (m) s = m[1];
  return s;
}

function getOfficialWinterExams(groupName) {
  const key = normExamGroupKey(groupName);
  const rows = EXAMS_2026_WINTER[key];
  if (!rows) return [];
  return rows.map(([isoDate, start, subject, teacher, room]) => {
    const end = start === '14:00' ? '16:30' : '11:30';
    return { isoDate, start, end, subject, teacher, room };
  });
}

function dmyToIso(dmy) {
  const [dd, mm, yyyy] = String(dmy || '').split('.');
  if (!dd || !mm || !yyyy) return '';
  return `${yyyy}-${mm}-${dd}`;
}

function isoToDmy(iso) {
  const [yyyy, mm, dd] = String(iso || '').split('-');
  if (!dd || !mm || !yyyy) return '';
  return `${dd}.${mm}.${yyyy}`;
}

function weekdayUaLowerFromIso(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return ["неділя", "понеділок", "вівторок", "середа", "четвер", "п'ятниця", "субота"][dt.getUTCDay()] || '';
}

function isInExamOrWinterBreak(isoDate) {
  return Boolean(isoDate && isoDate >= EXAM_SESSION_START_ISO && isoDate <= WINTER_BREAK_END_ISO);
}

function applyExamSessionOverlay(rawSchedule, groupName, range = null) {
  const officialExams = getOfficialWinterExams(groupName);
  const hasOfficialExams = officialExams.length > 0;
  const byIso = new Map();

  // 1. Filter raw Dekanat days: strip ALL regular lessons during 2026-12-19 .. 2027-02-07
  for (const day of (rawSchedule?.days || [])) {
    const iso = dmyToIso(day.date);
    if (!iso) continue;
    if (isInExamOrWinterBreak(iso)) {
      if (hasOfficialExams) {
        // Official exam PDF replaces all Dekanat classes in this window
        continue;
      }
      // Non-faculty group fallback: keep ONLY exam/consultation entries if Dekanat has any, drop regular lessons
      const examSlots = [];
      for (const slot of (day.slots || [])) {
        const onlyExams = (slot.lessons || []).filter(l => /^(Екз|Конс)$/i.test(String(l.type || '').trim()));
        if (onlyExams.length) examSlots.push({ ...slot, lessons: onlyExams });
      }
      if (examSlots.length) {
        byIso.set(iso, { date: day.date, weekday: day.weekday, slots: examSlots });
      }
      continue;
    }
    // Dates < 2026-12-19 or >= 2027-02-08 (2nd semester!): keep untouched
    byIso.set(iso, day);
  }

  const rangeStartIso = range?.sdate ? dmyToIso(range.sdate) : '';
  const rangeEndIso = range?.edate ? dmyToIso(range.edate) : '';
  const rangeTouchesBreak = !rangeStartIso || (rangeStartIso <= WINTER_BREAK_END_ISO && rangeEndIso >= EXAM_SESSION_START_ISO);

  // 2. Inject official exams while we are still in or touching the winter exam/break window (<= 2027-02-07).
  // Starting 2027-02-08 (2nd semester), rangeTouchesBreak is false -> pure 2nd-semester Dekanat schedule!
  if (hasOfficialExams && rangeTouchesBreak) {
    for (const ex of officialExams) {
      const iso = ex.isoDate;
      if (!byIso.has(iso)) {
        byIso.set(iso, {
          date: isoToDmy(iso),
          weekday: weekdayUaLowerFromIso(iso),
          slots: [],
        });
      }
      const dayObj = byIso.get(iso);
      dayObj.slots.push({
        number: ex.start === '14:00' ? 4 : 1,
        start: ex.start,
        end: ex.end,
        lessons: [{
          subject: ex.subject,
          type: 'Екз',
          teacher: ex.teacher,
          room: ex.room,
          subgroup: null,
          groupInfo: null,
        }],
      });
    }
  }

  const sortedIsos = [...byIso.keys()].sort();
  const days = sortedIsos.map(iso => byIso.get(iso));

  let lastExamDate = EXAM_SESSION_DEFAULT_END_ISO;
  if (hasOfficialExams) {
    lastExamDate = officialExams[officialExams.length - 1].isoDate;
  } else {
    const fallbackExamIsos = sortedIsos.filter(iso => isInExamOrWinterBreak(iso));
    if (fallbackExamIsos.length) lastExamDate = fallbackExamIsos[fallbackExamIsos.length - 1];
  }

  return {
    group: rawSchedule?.group || groupName,
    from: rawSchedule?.from || range?.sdate || null,
    to: rawSchedule?.to || range?.edate || null,
    days,
    notPublished: rangeTouchesBreak ? false : Boolean(rawSchedule?.notPublished),
    empty: rangeTouchesBreak ? false : Boolean(rawSchedule?.empty),
    examSession: {
      active: rangeTouchesBreak,
      sessionStart: EXAM_SESSION_START_ISO,
      breakEnd: WINTER_BREAK_END_ISO,
      semesterStart: SECOND_SEMESTER_START_ISO,
      hasOfficialExams,
      lastExamDate,
      allExams: rangeTouchesBreak ? officialExams : [],
    },
  };
}

async function getEffectiveGroupSchedule(group, range) {
  const sIso = dmyToIso(range?.sdate);
  const eIso = dmyToIso(range?.edate);
  const officialExams = getOfficialWinterExams(group);
  // Fast-path: if the entire requested range lies inside exam session + winter break (2026-12-19 .. 2027-02-07)
  // and this group has official PDF exams, zero Dekanat classes are needed -> instant 0ms response!
  if (officialExams.length > 0 && sIso >= EXAM_SESSION_START_ISO && eIso <= WINTER_BREAK_END_ISO) {
    return applyExamSessionOverlay({ group, from: range.sdate, to: range.edate, days: [] }, group, range);
  }
  // Otherwise (e.g. range touches >= 2027-02-08 for 2nd semester, or non-faculty group), fetch Dekanat and overlay
  try {
    const raw = await getSchedule(group, range);
    return applyExamSessionOverlay(raw, group, range);
  } catch (err) {
    if (officialExams.length > 0 && sIso <= WINTER_BREAK_END_ISO && eIso >= EXAM_SESSION_START_ISO) {
      return applyExamSessionOverlay({ group, from: range?.sdate, to: range?.edate, days: [] }, group, range);
    }
    throw err;
  }
}

const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;

async function handleScheduleRoutes(request, env, ctx) {
  const url = new URL(request.url);
  if (!['/groups', '/schedule', '/teachers', '/teacher-schedule', '/ical'].includes(url.pathname)) return null;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);

  try {
    if (url.pathname === '/groups') {
      const q = url.searchParams.get('q') || '';
      return json(await getSuggestionGroups(q), 200, { 'Cache-Control': 'public, max-age=3600' });
    }

    if (url.pathname === '/teachers') {
      const q = url.searchParams.get('q') || '';
      return json(await getSuggestionTeachers(q), 200, { 'Cache-Control': 'public, max-age=3600' });
    }

    if (url.pathname === '/teacher-schedule') {
      const rawTeacher = (url.searchParams.get('teacher') || '').trim();
      if (!rawTeacher) return json({ error: 'teacher is required' }, 400);
      const range = getTwoWeekRange();
      const resolvedTeacher = await resolveFullTeacherName(rawTeacher);
      const cacheKey = `t_sched:${resolvedTeacher}:${range.sdate}_${range.edate}`;
      if (memoryScheduleCache.has(cacheKey)) {
        const mem = memoryScheduleCache.get(cacheKey);
        if (mem && (Date.now() - (mem.ts || 0) < 900000)) {
          return json({ ok: true, ...mem.schedule }, 200, { 'Cache-Control': 'public, max-age=600' });
        }
      }
      const sched = await getTeacherSchedule(resolvedTeacher, range);
      memoryScheduleCache.set(cacheKey, { ts: Date.now(), schedule: sched });
      return json({ ok: true, ...sched }, 200, { 'Cache-Control': 'public, max-age=600' });
    }

    if (url.pathname === '/ical') {
      const group = (url.searchParams.get('group') || '').trim();
      if (!group) return json({ error: 'group is required' }, 400);
      const sub = url.searchParams.get('sub') || 'all';
      const eng = url.searchParams.get('eng') || 'all';
      const range = getTwoWeekRange();
      const cacheKey = `sched_cache_v2:${group}:${range.sdate}_${range.edate}`;
      let sched = memoryScheduleCache.get(cacheKey)?.schedule;
      if (!sched) {
        const kv = env?.PREFS_KV;
        if (kv && !checkKvBlocked()) {
          try {
            const raw = await globalSafeKvGet(kv, cacheKey);
            if (raw) sched = JSON.parse(raw)?.schedule;
          } catch {}
        }
      }
      if (!sched) {
        sched = await getEffectiveGroupSchedule(group, range);
        if (sched?.days) {
          memoryScheduleCache.set(cacheKey, { ts: Date.now(), schedule: sched });
        }
      } else {
        sched = applyExamSessionOverlay(sched, group, range);
      }
      const icsBody = buildIcsCalendar(group, sched, sub, eng);
      return new Response(icsBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `inline; filename="schedule-${encodeURIComponent(group)}.ics"`,
          'Cache-Control': 'public, max-age=1800',
          ...CORS_HEADERS,
        },
      });
    }

    if (url.pathname === '/schedule') {
      const group = url.searchParams.get('group');
      if (!group) return json({ error: 'group is required' }, 400);

      const sdate = url.searchParams.get('sdate');
      const edate = url.searchParams.get('edate');
      const range = DATE_RE.test(sdate || '') && DATE_RE.test(edate || '')
        ? { sdate, edate }
        : getTwoWeekRange();

      const kv = env?.PREFS_KV;
      const cleanGroup = String(group).trim();
      const cacheKey = `sched_cache_v2:${cleanGroup}:${range.sdate}_${range.edate}`;
      const fallbackKey = `sched_fallback_v2:${cleanGroup}`;

      // 1. Instant RAM Cache (0ms latency)
      const FRESH_TTL_MS = 900000;
      if (memoryScheduleCache.has(cacheKey)) {
        const mem = memoryScheduleCache.get(cacheKey);
        if (mem && mem.schedule && (Date.now() - (mem.ts || 0) < FRESH_TTL_MS)) {
          return json(mem.schedule, 200, {
            'Cache-Control': 'public, max-age=600',
            'X-Cache-Status': 'RAM-HIT'
          });
        }
      }

      let cachedEntry = null;
      if (kv && !checkKvBlocked()) {
        try {
          const raw = await globalSafeKvGet(kv, cacheKey);
          if (raw) cachedEntry = JSON.parse(raw);
        } catch {}
      }

      if (cachedEntry && cachedEntry.schedule && (Date.now() - (cachedEntry.ts || 0) < FRESH_TTL_MS)) {
        cachedEntry.schedule = applyExamSessionOverlay(cachedEntry.schedule, cleanGroup, range);
        memoryScheduleCache.set(cacheKey, cachedEntry);
        return json(cachedEntry.schedule, 200, {
          'Cache-Control': 'public, max-age=600',
          'X-Cache-Status': 'HIT'
        });
      }

      let fresh = null;
      let dekanatReachable = false;
      let lastErr = null;
      try {
        fresh = await getEffectiveGroupSchedule(cleanGroup, range);
        dekanatReachable = true;
        if (fresh && Array.isArray(fresh.days) && (fresh.days.length > 0 || !fresh.notPublished)) {
          const entryObj = { ts: Date.now(), schedule: fresh };
          memoryScheduleCache.set(cacheKey, entryObj);
          memoryScheduleCache.set(fallbackKey, entryObj);
          if (kv && !checkKvBlocked()) {
            const isBuiltInExam = Boolean(fresh.examSession?.active && fresh.examSession?.hasOfficialExams);
            const lastKvTime = cachedEntry?.ts || 0;
            if (!isBuiltInExam && Date.now() - lastKvTime > 24 * 3600 * 1000) {
              const entry = JSON.stringify(entryObj);
              const saveTask = globalSafeKvPut(kv, cacheKey, entry, { expirationTtl: 1209600 });
              if (ctx?.waitUntil) ctx.waitUntil(saveTask); else await saveTask.catch(() => {});
            }
          }
          return json(fresh, 200, {
            'Cache-Control': 'public, max-age=600',
            'X-Cache-Status': 'MISS'
          });
        }
      } catch (err) {
        lastErr = err;
        console.warn('Dekanat fetch failed, trying fallback cache:', err.message);
        dekanatReachable = false;
      }

      // If Dekanat was reachable and responded with 0 days outside exam/break period:
      if (dekanatReachable && (!fresh || !Array.isArray(fresh.days) || fresh.days.length === 0)) {
        return json({
          group: cleanGroup,
          days: [],
          notPublished: true,
          empty: true,
          message: `У Деканаті наразі немає опублікованого розкладу для групи ${cleanGroup} на цей період`
        }, 200, {
          'Cache-Control': 'public, max-age=300',
          'X-Cache-Status': 'NOT-PUBLISHED'
        });
      }

      // If Dekanat is unreachable (failed network/timeout), fall back to cached copy:
      if (cachedEntry && cachedEntry.schedule && cachedEntry.schedule.days?.length > 0) {
        return json({
          ...applyExamSessionOverlay(cachedEntry.schedule, cleanGroup, range),
          _isStaleFallback: true,
          _cachedAt: cachedEntry.ts || null
        }, 200, {
          'Cache-Control': 'public, max-age=60',
          'X-Cache-Status': 'STALE-FALLBACK'
        });
      }

      if (memoryScheduleCache.has(fallbackKey)) {
        const fb = memoryScheduleCache.get(fallbackKey);
        if (fb && fb.schedule && fb.schedule.days?.length > 0) {
          return json({
            ...applyExamSessionOverlay(fb.schedule, cleanGroup, range),
            _isStaleFallback: true,
            _cachedAt: fb.ts || null
          }, 200, {
            'Cache-Control': 'public, max-age=60',
            'X-Cache-Status': 'RAM-FALLBACK'
          });
        }
      }

      if (kv && !checkKvBlocked()) {
        try {
          const rawFb = await globalSafeKvGet(kv, fallbackKey);
          if (rawFb) {
            const fb = JSON.parse(rawFb);
            if (fb && fb.schedule && fb.schedule.days?.length > 0) {
              return json({
                ...applyExamSessionOverlay(fb.schedule, cleanGroup, range),
                _isStaleFallback: true,
                _cachedAt: fb.ts || null
              }, 200, {
                'Cache-Control': 'public, max-age=60',
                'X-Cache-Status': 'STALE-FALLBACK'
              });
            }
          }
        } catch {}
      }

      return json({
        error: 'Сервер Деканату ЛНУ тимчасово не відповідає, резервна копія для цієї групи ще не збережена',
        dekanatDown: true,
        details: lastErr?.message || null
      }, 502);
    }
  } catch (error) {
    return json({ error: error.message }, 502);
  }
}

export { getKyivDateParts, getTwoWeekRange, getEffectiveGroupSchedule, applyExamSessionOverlay, getOfficialWinterExams, EXAM_SESSION_DEFAULT_END_ISO, isInExamOrWinterBreak, WINTER_BREAK_END_ISO, EXAM_SESSION_START_ISO, isoToDmy, getSuggestionGroups, handleScheduleRoutes };
