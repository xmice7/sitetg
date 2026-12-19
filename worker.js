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

const DEKANAT = 'https://dekanat.lnu.edu.ua/cgi-bin/timetable.cgi';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Telegram-Init-Data, X-Admin-Password',
};

const win1251Decoder = new TextDecoder('windows-1251');

const win1251Table = (() => {
  const map = new Map();
  for (let b = 0x80; b <= 0xff; b++) {
    map.set(win1251Decoder.decode(new Uint8Array([b])), b);
  }
  return map;
})();

function encodeWin1251Param(value) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.charCodeAt(0);
    const byte = code < 0x80 ? code : win1251Table.get(ch);
    if (byte === undefined) continue; 
    out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

function encodeForm(params) {
  return Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeWin1251Param(value)}`)
    .join('&');
}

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

function decodeEntities(str) {
  return str
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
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

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...extraHeaders },
  });
}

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
  if (!kv || checkKvBlocked()) return;
  try {
    await kv.put(key, val, opt);
  } catch (e) {
    handleKvError(e, 'put', key);
  }
}

async function globalSafeKvDelete(kv, key) {
  if (!kv || checkKvBlocked()) return;
  try {
    await kv.delete(key);
  } catch (e) {
    handleKvError(e, 'delete', key);
  }
}

async function globalSafeKvGet(kv, key) {
  if (!kv || checkKvBlocked()) return null;
  try {
    return await kv.get(key);
  } catch (e) {
    handleKvError(e, 'get', key);
    return null;
  }
}

// Global In-Memory Caches for worker isolate
const memoryScheduleCache = new Map(); // cacheKey -> { ts, schedule, normalized }
const memoryAvatarCache = new Map();   // userId -> { buffer, contentType, ts }
const memoryUserLastSaved = new Map(); // userId -> ts
const memoryUinfoKvSaved = new Map();  // userId -> ts
const memorySentNotifs = new Set();    // tgChatId:gradeKey -> dedupe in RAM
const memoryDekanatCache = new Map();  // userId -> { ts, data }
const memoryDekanatCreds = new Map();  // userId -> { user_name, user_pwd }
const memoryUserSyncCache = new Map(); // uid -> syncData
const memoryUserCards = new Map();     // uid -> { id, name, username, group, ts }
const memoryUsernameToUid = new Map(); // username -> uid
const memoryDekanatLastChecked = new Map(); // userId -> ts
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

/* =========================================================================
   DEKANAT LNU JOURNAL & GRADES ENGINE
   ========================================================================= */

const DEKANAT_CLASSMAN_URL = 'https://dekanat.lnu.edu.ua/cgi-bin/classman.cgi';

function parseCookiesFromHeaders(headers, existingJar = new Map()) {
  const jar = new Map(existingJar);
  if (!headers) return jar;
  const rawCookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie')].filter(Boolean);

  for (const raw of rawCookies) {
    const parts = String(raw).split(/,(?=[^;]+=[^;]+)/);
    for (const part of parts) {
      const firstPair = part.split(';')[0].trim();
      const eqIdx = firstPair.indexOf('=');
      if (eqIdx > 0) {
        const name = firstPair.slice(0, eqIdx).trim();
        const value = firstPair.slice(eqIdx + 1).trim();
        if (name && !['path', 'expires', 'domain', 'samesite', 'secure', 'httponly', 'max-age'].includes(name.toLowerCase())) {
          jar.set(name, value);
        }
      }
    }
  }
  return jar;
}

function jarToCookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

const GRADE_CATEGORIES = {
  "Лек": { label: "Контроль на лекції", icon: "📖", color: "#3b82f6" },
  "ПрСем": { label: "Практич./Семін. зан.", icon: "✍️", color: "#8b5cf6" },
  "Лаб": { label: "Лабораторні роб.", icon: "🔬", color: "#10b981" },
  "ІнЗан": { label: "Інд. заняття", icon: "👤", color: "#06b6d4" },
  "Сам": { label: "Контроль самостійної", icon: "📝", color: "#f59e0b" },
  "ІндЗд": { label: "Інд. завд: КП, КР, РГР", icon: "📑", color: "#ec4899" },
  "Доп": { label: "Доповідь", icon: "🎤", color: "#6366f1" },
  "ПрЗд": { label: "Перездача (відпрац.)", icon: "🔄", color: "#f97316" },
  "МК": { label: "Модульний контроль", icon: "📊", color: "#ef4444" },
  "КтР": { label: "Контрольна робота", icon: "📋", color: "#e11d48" },
  "Тест": { label: "Тест", icon: "⏱️", color: "#14b8a6" },
  "Кол": { label: "Колоквіум", icon: "🗣️", color: "#a855f7" },
  "Інше": { label: "Інше", icon: "📌", color: "#64748b" },
  "Екз": { label: "Екзамен", icon: "🎓", color: "#dc2626" },
  "ЗалДз": { label: "Залік / диф. зал.", icon: "✅", color: "#059669" }
};

function extractStudentDossier(html, detectedGroup = "", fallbackUserName = "") {
  const plainText = stripTags(html);
  function matchField(regex) {
    const m = plainText.match(regex);
    return m ? m[1].replace(/^[":\s]+|[":\s]+$/g, "").trim() : "";
  }

  // Group: handles "Група" and "Группа"
  let group = matchField(/Груп+а(?::|\s+)?([^\n\r|<|]+?)(?=(?:Форма|Наказ|Термін|Спеціальність|Ступінь|$))/i);
  if (!group) group = matchField(/Груп+а(?::|\s+)?([^\n\r|<|]+)/i);
  if (!group && detectedGroup) group = detectedGroup;
  group = (group || "").trim();

  // University
  let university = matchField(/(?:Університет(?::|\s+)?|(?:^|\s))((?:Львівський\s+національний\s+університет[^\n\r|<]*?)|(?:[^\n\r|<]+університет[^\n\r|<]*?))(?=(?:Факультет|Спеціальність|Ступінь|$))/i);
  if (!university || university.length < 8 || /Загальна|інформація/i.test(university)) {
    university = "Львівський національний університет імені Івана Франка";
  } else {
    university = university.replace(/^(?:Загальна\s+інформація\s+)+/i, "").trim();
  }

  // Faculty: handles e.g. "Факультет Факультет електроніки..." or "Географічний факультет"
  let faculty = matchField(/Факультет(?:\s+Факультет)?(?::|\s+)?([^\n\r|<]+?)(?=(?:Спеціальність|Ступінь|Освітній|Груп+а|Форма|Наказ|$))/i);
  if (!faculty) faculty = matchField(/Факультет(?::|\s+)?([^\n\r|<]+)/i);
  if (faculty) {
    faculty = faculty.replace(/^(?:Факультет\s+)+/i, "Факультет ").trim();
    if (!faculty.toLowerCase().includes("факультет")) {
      faculty = "Факультет " + faculty;
    }
  }

  // Specialty: strip quotes
  let specialty = matchField(/Спеціальність(?::|\s+)?([^\n\r|<]+?)(?=(?:Ступінь|Освітній|Груп+а|Форма|Наказ|$))/i);
  if (!specialty) specialty = matchField(/Спеціальність(?::|\s+)?([^\n\r|<]+)/i);
  if (specialty) specialty = specialty.replace(/^["'«`]|["'»`]$/g, '').trim();

  // Degree
  let degree = matchField(/(?:Ступінь(?:\s*\/\s*Освітньо-професійний ступінь)?|Освітній ступінь|Освітньо-професійний ступінь)(?::|\s+)?([^\n\r|<]+?)(?=(?:Груп+а|Форма|Наказ|$))/i);
  if (!degree) degree = matchField(/(?:Ступінь|Освітній ступінь)(?::|\s+)?([^\n\r|<]+)/i);

  // Form of study
  let studyForm = matchField(/Форма навчання(?::|\s+)?([^\n\r|<]+?)(?=(?:Форма оплати|Наказ|Термін|$))/i);
  if (!studyForm) studyForm = matchField(/Форма навчання(?::|\s+)?([^\n\r|<]+)/i);

  // Form of payment
  let paymentForm = matchField(/Форма оплати(?:\s+навчання)?(?::|\s+)?([^\n\r|<]+?)(?=(?:Наказ|Термін|Дата|$))/i);
  if (!paymentForm) paymentForm = matchField(/Форма оплати(?:\s+навчання)?(?::|\s+)?([^\n\r|<]+)/i);

  // Enrollment order
  let enrollmentOrder = matchField(/Наказ на зарахування(?::|\s+)?([^\n\r|<]+?)(?=(?:Термін|Дата|$))/i);
  if (!enrollmentOrder) enrollmentOrder = matchField(/Наказ на зарахування(?::|\s+)?([^\n\r|<]+)/i);

  // Study term
  let studyTerm = matchField(/Термін навчання(?::|\s+)?([^\n\r|<]+?)(?=(?:Дата|$))/i);
  if (!studyTerm) studyTerm = matchField(/Термін навчання(?::|\s+)?([^\n\r|<]+)/i);

  // Graduation date
  let graduationDate = matchField(/Дата закінчення(?:\s+навчання)?(?::|\s+)?(\d{2}\.\d{2}\.\d{4})/i);
  if (!graduationDate) graduationDate = matchField(/Дата закінчення(?:\s+навчання)?(?::|\s+)?([^\n\r|<]+)/i);

  // Course: determined by the first digit after letters/hyphen in group name (e.g. ФЕП-23с -> 2, ФПМ-11 -> 1)
  let course = null;
  const grpForCourse = group || detectedGroup || "";
  const courseMatch = grpForCourse.match(/[А-ЯІЇЄҐA-Z]+-?(\d)/i);
  if (courseMatch) {
    const c = parseInt(courseMatch[1], 10);
    if (c >= 1 && c <= 6) course = c;
  }

  // --- Dynamic Group Enrichment Fallbacks (only non-sensitive structural metadata) ---
  if (!faculty) {
    if (/^ФЕ/i.test(group)) {
      faculty = "Факультет електроніки та комп`ютерних технологій";
    } else if (/^ПМ/i.test(group)) {
      faculty = "Факультет прикладної математики та інформатики";
    } else if (/^МЕ|^ЕК/i.test(group)) {
      faculty = "Економічний факультет";
    } else if (/^ЮР/i.test(group)) {
      faculty = "Юридичний факультет";
    } else if (/^ФІЛ|^ФЛ/i.test(group)) {
      faculty = "Філологічний факультет";
    } else if (/^ІСТ/i.test(group)) {
      faculty = "Історичний факультет";
    } else if (/^ХЕМ/i.test(group)) {
      faculty = "Хімічний факультет";
    } else if (/^ФІЗ|^АСТ/i.test(group)) {
      faculty = "Фізичний факультет";
    } else if (/^БІО/i.test(group)) {
      faculty = "Біологічний факультет";
    } else if (/^ГЕО/i.test(group)) {
      faculty = "Географічний факультет";
    } else if (/^МВ/i.test(group)) {
      faculty = "Факультет міжнародних відносин";
    } else if (/^ЖУР/i.test(group)) {
      faculty = "Факультет журналістики";
    }
  }

  if (!specialty) {
    if (/^ФЕП/i.test(group)) {
      specialty = '"Інженерія програмного забезпечення"';
    } else if (/^ФЕІ/i.test(group)) {
      specialty = '"Інформаційні системи та технології"';
    } else if (/^ФЕС/i.test(group)) {
      specialty = '"Комп`ютерні науки"';
    } else if (/^ФЕБ/i.test(group)) {
      specialty = '"Кібербезпека"';
    } else if (/^ФЕЕ/i.test(group)) {
      specialty = '"Електроніка"';
    } else if (/^ФЕМ/i.test(group)) {
      specialty = '"Телекомунікації та радіотехніка"';
    } else if (/^ПМІ/i.test(group)) {
      specialty = '"Інформатика"';
    } else if (/^ПМА/i.test(group)) {
      specialty = '"Прикладна математика"';
    } else if (/^ПМС/i.test(group)) {
      specialty = '"Системний аналіз"';
    }
  }

  if (!degree && course) {
    degree = (course >= 5 || /м$/i.test(group)) ? "магістр" : "бакалавр";
  }

  if (!studyForm && group) {
    studyForm = /з$/i.test(group) ? "Заочна" : "Денна";
  }

  if (!studyTerm && degree) {
    studyTerm = degree.toLowerCase().includes("магістр") ? "1 р. 4 міс." : "3 р. 10 міс.";
  }

  return {
    university: university || "Львівський національний університет імені Івана Франка",
    faculty: faculty || "",
    specialty: specialty || "",
    degree: degree || "",
    group: group || detectedGroup || "",
    course: course,
    studyForm: studyForm || "",
    paymentForm: paymentForm || "",
    enrollmentOrder: enrollmentOrder || "",
    studyTerm: studyTerm || "",
    graduationDate: graduationDate || ""
  };
}

function findGradesTable(html) {
  const allTables = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)];
  if (!allTables.length) return null;

  // Prefer table that has grades indicators (бал, ects, grade category headers)
  for (const t of allTables) {
    const tableHtml = t[1];
    const hasScoreHeader = /<(?:th|td)[^>]*>[\s\S]*?(?:бал|ects|підсумок|разом)[\s\S]*?<\/(?:th|td)>/i.test(tableHtml) ||
                           /class=["\x27][^"\x27]*(?:bal|ects|grade)/i.test(tableHtml);
    const hasGradeCategory = /<(?:th|td)[^>]*>[\s\S]*?(?:Лаб|ПрСем|Лек|МК|КтР|Тест|Кол|Зал|ІндЗд|Сам)[\s\S]*?<\/(?:th|td)>/i.test(tableHtml);
    const hasDiscipline = /<(?:th|td)[^>]*>[\s\S]*?(?:Дисципліна|Предмет|Назва)[\s\S]*?<\/(?:th|td)>/i.test(tableHtml);

    if (hasScoreHeader || (hasGradeCategory && hasDiscipline) || hasGradeCategory) {
      return t;
    }
  }

  // Fallback: table with maximum row count > 1
  let bestTable = allTables[0];
  let maxCells = 0;
  for (const t of allTables) {
    const cellsCount = (t[1].match(/<(?:td|th)/gi) || []).length;
    if (cellsCount > maxCells) {
      maxCells = cellsCount;
      bestTable = t;
    }
  }
  return bestTable;
}

function extractStudentName(html, fallbackUserName = "") {
  function clean(s) {
    if (!s) return "";
    return s.replace(/<[^>]*>/g, " ")
            .replace(/&nbsp;/g, " ")
            .replace(/ПС-Журнал.*?Web/i, "")
            .replace(/Авторизація користувача/i, "")
            .replace(/Загальна інформація/i, "")
            .replace(/\s+/g, " ")
            .trim();
  }

  const UKR_NAME_3_RE = /([А-ЯІЇЄҐ][а-яіїєґ'\-]+(?:\s+[А-ЯІЇЄҐ][а-яіїєґ'\-]+){1,2})/;

  // Strip all tags to plain text for reliable matching
  const plain = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

  // 1. PRIMARY: Match login surname + first name + patronymic in plain text or HTML
  // (In Dekanat, student logs in with user_name, and navbar displays full "Корж Олексій Олександрович")
  if (fallbackUserName && fallbackUserName.trim().length >= 2) {
    const s = fallbackUserName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mSurnameFirst = plain.match(new RegExp(`(?:^|[^А-Яа-яІіЇїЄєҐґ'\`])(${s}\\s+[А-ЯІЇЄҐ][а-яіїєґ'\`\\-]+\\s+[А-ЯІЇЄҐ][а-яіїєґ'\`\\-]+)(?:$|[^А-Яа-яІіЇїЄєҐґ'\`])`, "i"));
    if (mSurnameFirst) {
      const name = clean(mSurnameFirst[1]);
      if (name && name.length > 5) return name;
    }
    const mSurnameLast = plain.match(new RegExp(`(?:^|[^А-Яа-яІіЇїЄєҐґ'\`])([А-ЯІЇЄҐ][а-яіїєґ'\`\\-]+\\s+[А-ЯІЇЄҐ][а-яіїєґ'\`\\-]+\\s+${s})(?:$|[^А-Яа-яІіЇїЄєҐґ'\`])`, "i"));
    if (mSurnameLast) {
      const name = clean(mSurnameLast[1]);
      if (name && name.length > 5) return name;
    }
  }

  // 2. Look in Bootstrap navbar brand / navbar-text / navbar-nav
  const navBrandMatches = [...html.matchAll(/<(?:a|span|div|p|li)[^>]*class=["\x27][^"'\x27]*(?:navbar-brand|navbar-text|user-name|student-name)[^"'\x27]*["\x27][^>]*>([\s\S]*?)<\/(?:a|span|div|p|li)>/gi)];
  for (const m of navBrandMatches) {
    const text = clean(m[1]);
    const nm = text.match(UKR_NAME_3_RE);
    if (nm && nm[1].length > 4 && !/Загальна|Авторизація|ПС-Журнал/i.test(nm[1])) {
      return nm[1].trim();
    }
  }

  // 3. Look in text immediately preceding navbar menu items ("Навчання студента", "Заборгованості", "Розклад", "Опитування")
  const beforeNavMatch = html.match(/([А-ЯІЇЄҐ][а-яіїєґ'\`\\-]+(?:\s+[А-ЯІЇЄҐ][а-яіїєґ'\`\\-]+){1,2})[\s\S]{0,140}?(?:Навчання студента|Заборгованості|Розклад|Опитування)/i);
  if (beforeNavMatch) {
    const text = clean(beforeNavMatch[1]);
    const nm = text.match(UKR_NAME_3_RE);
    if (nm && nm[1].length > 4 && !/Загальна|Авторизація|інформація/i.test(nm[1])) {
      return nm[1].trim();
    }
  }

  // 4. "Студент: Прізвище Ім'я По батькові" in plain text
  const studentTextMatch = plain.match(/(?:Студент|ПІБ)[\s:]+([А-ЯІЇЄҐ][а-яіїєґ'\-]+(?:\s+[А-ЯІЇЄҐ][а-яіїєґ'\-]+){1,2})/i);
  if (studentTextMatch) {
    const name = clean(studentTextMatch[1]);
    if (name && name !== "Студент" && name.length > 4) return name;
  }

  // 5. "Прізвище, ім'я по батькові: Прізвище Ім'я По батькові"
  const pibTextMatch = plain.match(/Прізвище[,\s]*(?:ім['\x27`]я)?[,\s]*(?:по батькові)?[\s:]+([А-ЯІЇЄҐ][а-яіїєґ'\-]+(?:\s+[А-ЯІЇЄҐ][а-яіїєґ'\-]+){1,2})/i);
  if (pibTextMatch) {
    const name = clean(pibTextMatch[1]);
    if (name && name !== "Студент" && name.length > 4) return name;
  }

  // 6. "Журнал успішності студента: Прізвище Ім'я По батькові"
  const journalTextMatch = plain.match(/Журнал успішності студента:?\s+([А-ЯІЇЄҐ][а-яіїєґ'\-]+(?:\s+[А-ЯІЇЄҐ][а-яіїєґ'\-]+){1,2})/i);
  if (journalTextMatch) {
    const name = clean(journalTextMatch[1]);
    if (name && name !== "Студент" && name.length > 4) return name;
  }

  // 7. Table cell format in raw HTML: <th>Студент</th><td>NAME</td>
  const cellMatch = html.match(/<(?:th|td)[^>]*>\s*(?:Студент|ПІБ)\s*:?\s*<\/(?:th|td)>\s*<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>/i);
  if (cellMatch) {
    const name = clean(cellMatch[1]);
    if (name && name !== "Студент" && name.length > 2) return name;
  }

  // 8. Fallback: capitalise the login surname
  if (fallbackUserName && fallbackUserName.trim()) {
    const trimmed = fallbackUserName.trim();
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  }

  return "Студент";
}

function parseDekanatGrades(html, fallbackUserName = "") {
  const studentName = extractStudentName(html, fallbackUserName);

  const groupMatch = html.match(/Група:\s*<b>([^<]+)<\/b>/i) || html.match(/Група:\s*([^|<]+)/i);
  const group = groupMatch ? stripTags(groupMatch[1]).trim() : "";

  const dossier = extractStudentDossier(html, group, fallbackUserName);
  dossier.studentName = studentName;

  const allTables = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)];
  if (!allTables.length) return { studentName, group: dossier.group || group, dossier, subjects: [], average: "0" };

  // Identify all tables that could contain grades
  const candidateTables = [];
  for (const t of allTables) {
    const tableHtml = t[1];
    const hasScoreHeader = /<(?:th|td)[^>]*>[\s\S]*?(?:бал|ects|підсумок|разом)[\s\S]*?<\/(?:th|td)>/i.test(tableHtml) ||
                           /class=["\x27][^"\x27]*(?:bal|ects|grade)/i.test(tableHtml);
    const hasGradeCategory = /<(?:th|td)[^>]*>[\s\S]*?(?:Лаб|ПрСем|Лек|МК|КтР|Тест|Кол|Зал|ІндЗд|Сам)[\s\S]*?<\/(?:th|td)>/i.test(tableHtml);
    const hasDiscipline = /<(?:th|td)[^>]*>[\s\S]*?(?:Дисципліна|Предмет|Назва)[\s\S]*?<\/(?:th|td)>/i.test(tableHtml);

    if (hasScoreHeader || (hasGradeCategory && hasDiscipline) || hasGradeCategory) {
      candidateTables.push(t);
    }
  }

  if (!candidateTables.length) {
    let bestTable = allTables[0];
    let maxCells = 0;
    for (const t of allTables) {
      const cellsCount = (t[1].match(/<(?:td|th)/gi) || []).length;
      if (cellsCount > maxCells) {
        maxCells = cellsCount;
        bestTable = t;
      }
    }
    candidateTables.push(bestTable);
  }

  const subjectMap = new Map();

  for (const tableMatch of candidateTables) {
    const tableHtml = tableMatch[1];
    const trMatches = [...tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    if (trMatches.length < 2) continue;

    let headerRowIndex = 0;
    let maxHeaderCols = 0;
    for (let i = 0; i < Math.min(trMatches.length, 4); i++) {
      const rHtml = trMatches[i][1];
      const cells = [...rHtml.matchAll(/<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)];
      const text = stripTags(rHtml).toLowerCase();
      const hasKeyWords = /дисциплін|предмет|викладач|№|бал|ects|лаб|лек|семестр|підсум/i.test(text);
      if (cells.length > maxHeaderCols && (hasKeyWords || cells.length > 2)) {
        maxHeaderCols = cells.length;
        headerRowIndex = i;
      }
    }

    const headerRow = trMatches[headerRowIndex][1];
    let cellMatches = [...headerRow.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)];
    if (!cellMatches.length) {
      cellMatches = [...headerRow.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
    }

    const headers = cellMatches.map((m, idx) => {
      const raw = m[1];
      const titleMatch = m[0].match(/title=["\x27]([^"\x27]*)["\x27]/i);
      const title = titleMatch ? titleMatch[1] : "";
      const text = stripTags(raw);
      const dateMatch = raw.match(/(\d{2}\.\d{2}(?:\.\d{2,4})?)/);
      const date = dateMatch ? dateMatch[1] : "";

      let category = "Інше";
      const catList = ["Лек", "ПрСем", "Лаб", "ІнЗан", "Сам", "ІндЗд", "Доп", "ПрЗд", "МК", "КтР", "Тест", "Кол", "Екз", "ЗалДз"];
      for (const c of catList) {
        if (text.toLowerCase().includes(c.toLowerCase()) || title.toLowerCase().includes(c.toLowerCase())) {
          category = c;
          break;
        }
      }

      const isNumCol = /^(?:№|n|n\s*з\/п|з\/п)$/i.test(text.trim());
      const isSubjectCol = /дисциплін|предмет|назва/i.test(text) || /дисциплін|предмет/i.test(title);
      const isTeacherCol = /викладач|прізвище\s*вик|вчитель/i.test(text) || /викладач/i.test(title);
      const isBal = /бал|всього|разом|підсумок/i.test(text) || /class=["\x27][^"\x27]*bal/i.test(m[0]);
      const isEcts = /ects/i.test(text) || /class=["\x27][^"\x27]*ects/i.test(m[0]);
      const isAbsencesSummaryCol = /пропуск|невиправд/i.test(text) || /пропуск|невиправд/i.test(title);

      return { idx, text, title, date, category, isNumCol, isSubjectCol, isTeacherCol, isBal, isEcts, isAbsencesSummaryCol };
    });

    let subjectColIdx = headers.findIndex(h => h.isSubjectCol);
    if (subjectColIdx === -1) {
      subjectColIdx = headers[0]?.isNumCol ? 1 : 0;
    }

    let teacherColIdx = headers.findIndex(h => h.isTeacherCol);
    if (teacherColIdx === -1) {
      if (subjectColIdx === 0 && headers.length > 1 && !headers[1].isBal && !headers[1].isEcts && headers[1].category === "Інше") {
        teacherColIdx = 1;
      } else if (subjectColIdx === 1 && headers.length > 2 && !headers[2].isBal && !headers[2].isEcts && headers[2].category === "Інше") {
        teacherColIdx = 2;
      }
    }

    for (let i = headerRowIndex + 1; i < trMatches.length; i++) {
      const rowHtml = trMatches[i][1];
      const tdMatches = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
      if (tdMatches.length < 2) continue;

      const rowFullText = stripTags(rowHtml);
      if (/підсумок|всього|середній|разом/i.test(rowFullText) && !rowFullText.includes("дисциплін")) {
        continue;
      }

      let subject = "";
      let teacher = "";

      if (subjectColIdx >= 0 && tdMatches[subjectColIdx]) {
        subject = stripTags(tdMatches[subjectColIdx][1]);
      }

      if (/^\d+$/.test(subject) && tdMatches[subjectColIdx + 1]) {
        subject = stripTags(tdMatches[subjectColIdx + 1][1]);
        if (tdMatches[subjectColIdx + 2]) {
          teacher = stripTags(tdMatches[subjectColIdx + 2][1]);
        }
      } else if (teacherColIdx >= 0 && tdMatches[teacherColIdx]) {
        teacher = stripTags(tdMatches[teacherColIdx][1]);
      }

      subject = subject.replace(/^\d+[\.\)]\s*/, '').trim();
      if (!subject || subject.length < 2 || /^\d+$/.test(subject)) continue;

      let total = 0;
      let ects = "";
      let summaryAbsences = 0;
      const grades = [];

      tdMatches.forEach((td, colIdx) => {
        if (colIdx === subjectColIdx || colIdx === teacherColIdx || (colIdx === 0 && /^\d+$/.test(stripTags(td[1])))) {
          return;
        }
        const colHeader = headers[colIdx];
        const tdContent = stripTags(td[1]).trim();
        const tdTitle = (td[0].match(/title=["\x27]([^"\x27]*)["\x27]/i) || [])[1] || "";

        if (colHeader?.isBal) {
          const num = parseFloat(tdContent.replace(",", "."));
          if (!isNaN(num)) total = num;
        } else if (colHeader?.isEcts) {
          ects = tdContent.replace(/[^A-Za-z]/g, "").toUpperCase();
        } else if (colHeader?.isAbsencesSummaryCol) {
          const absNum = parseInt(tdContent, 10);
          if (!isNaN(absNum)) summaryAbsences = absNum;
        } else {
          if (tdContent && tdContent !== "-" && tdContent !== "0" && tdContent !== "&nbsp;" && tdContent !== "—") {
            const isAbsence = /^(?:[нnНN]|[нnНN]\/[бbБB]|[нnНN][бbБB]|не\s*був)$/i.test(tdContent) ||
                              /пропуск|не\s*був/i.test(tdContent) ||
                              /пропуск|не\s*був/i.test(tdTitle);
            const numVal = parseFloat(tdContent.replace(",", "."));
            const cat = colHeader?.category || "Інше";

            if (isAbsence) {
              grades.push({
                category: cat,
                categoryLabel: GRADE_CATEGORIES[cat]?.label || colHeader?.title || cat,
                date: colHeader?.date || "",
                value: "Н",
                isAbsence: true,
                note: tdTitle || "Пропуск заняття"
              });
            } else if (!isNaN(numVal)) {
              grades.push({
                category: cat,
                categoryLabel: GRADE_CATEGORIES[cat]?.label || colHeader?.title || cat,
                date: colHeader?.date || "",
                value: numVal,
                isAbsence: false,
                note: tdTitle
              });
            }
          }
        }
      });

      const currentGradeSum = grades.reduce((sum, g) => (!g.isAbsence && typeof g.value === 'number') ? sum + g.value : sum, 0);
      if (total === 0 && currentGradeSum > 0) {
        total = Math.round(currentGradeSum * 10) / 10;
      }

      if (!ects && total > 0) {
        if (total >= 90) ects = "A";
        else if (total >= 81) ects = "B";
        else if (total >= 71) ects = "C";
        else if (total >= 61) ects = "D";
        else if (total >= 51) ects = "E";
        else if (total >= 35) ects = "FX";
        else ects = "F";
      }

      const calculatedAbsences = grades.filter(g => g.isAbsence || g.value === 'Н' || g.value === 'н').length;
      const absencesCount = Math.max(summaryAbsences, calculatedAbsences);

      const item = { subject, teacher, total, ects, grades, absencesCount };
      const existing = subjectMap.get(subject);
      if (!existing || (item.total > existing.total) || (item.grades.length > existing.grades.length)) {
        subjectMap.set(subject, item);
      }
    }
  }

  const subjects = [...subjectMap.values()];
  const average = subjects.length ? (subjects.reduce((sum, s) => sum + s.total, 0) / subjects.length).toFixed(1) : "0";
  const totalAbsences = subjects.reduce((sum, s) => sum + (s.absencesCount || 0), 0);
  return {
    studentName,
    group: dossier.group || group,
    dossier,
    subjects,
    average,
    totalAbsences
  };
}

function parseSubjectMarksHtml(html, optText, escSurname) {
  let teacher = "";
  let grades = [];
  let total = 0;
  let summaryAbsences = 0;

  // Check format 1: new Dekanat v5.4 student-view (#mMarksStudent)
  if (html.includes('id="mMarksStudent"')) {
    const totalMatch = html.match(/(?:Сума балів|Підсумковий бал)[^<]*:\s*<strong[^>]*>([\d.,]+)<\/strong>/i);
    if (totalMatch) total = parseFloat(totalMatch[1].replace(',', '.'));

    const absenceMatch = html.match(/(?:Пропусків всього|Пропусків невиправданих)[^<]*:\s*<strong[^>]*>(\d+)<\/strong>/i);
    if (absenceMatch) summaryAbsences = parseInt(absenceMatch[1], 10);

    const tableMatch = html.match(/<table\b[^>]*id=["\x27]mMarksStudent["\x27][\s\S]*?<\/table>/i);
    if (tableMatch) {
      const tbodyMatch = tableMatch[0].match(/<tbody[\s\S]*?<\/tbody>/i);
      const tbodyHtml = tbodyMatch ? tbodyMatch[0] : tableMatch[0];
      const rows = [...tbodyHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];

      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const rowHtml = rows[rIdx][1];
        const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(c => stripTags(c[1]));
        if (cells.length < 3) continue;

        const date = cells[0] || '';
        const cat = cells[1] || 'Лек';
        const mark1 = cells[2] || '';
        const mark2 = cells[3] || '';
        const note = cells[4] || '';

        for (const mVal of [mark1, mark2].filter(Boolean)) {
          const isAbsence = /^(?:[нnНNhH]|[нnНNhH]\.|\.?[нnНNhH]|[нnНNhH][бbБB]?\/[нnНNhH]?[бbБBпpПP]?|[нnНNhH][бbБBпpПP]|не\s*був|не\s*була|п|пр)$/i.test(mVal) ||
                            /пропуск|не\s*був|не\s*була/i.test(mVal);
          const numVal = parseFloat(mVal.replace(',', '.'));

          if (isAbsence) {
            grades.push({
              category: cat,
              categoryLabel: GRADE_CATEGORIES[cat]?.label || cat,
              date,
              value: "Н",
              isAbsence: true,
              note: note || "Пропуск заняття"
            });
          } else if (!isNaN(numVal) && numVal > 0) {
            grades.push({
              category: cat,
              categoryLabel: GRADE_CATEGORIES[cat]?.label || cat,
              date,
              value: numVal,
              isAbsence: false,
              note: note || GRADE_CATEGORIES[cat]?.label || ""
            });
          }
        }
      }
    }
    return { matched: true, teacher, grades, total, summaryAbsences };
  }

  // Check format 2: legacy group-matrix view (#mMarks)
  if (html.includes('id="mMarks"')) {
    const rowMatch = html.match(new RegExp('<tr[^>]*data-fst=["\x27][^"\x27]*' + escSurname + '[\\s\\S]*?</tr>', 'i'))
                     || html.match(new RegExp('<tr[^>]*>[\\s\\S]*?' + escSurname + '[\\s\\S]*?</tr>', 'i'));
    if (!rowMatch) return { matched: false };

    const rowHtml = rowMatch[0];

    const theadMatch = html.match(/<thead[\s\S]*?<\/thead>/i);
    const theadHtml = theadMatch ? theadMatch[0] : "";
    const trMatches = [...theadHtml.matchAll(/<tr[\s\S]*?<\/tr>/gi)];

    const dateHeaders = [];
    if (trMatches.length >= 1) {
      const r0 = trMatches[0][0];
      const thCols = [...r0.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)];
      for (let thIdx = 0; thIdx < thCols.length; thIdx++) {
        const th = thCols[thIdx];
        const hth = (th[0].match(/data-hth=["\x27]([^"\x27]*)["\x27]/i) || [])[1] || "";
        const title = (th[0].match(/title=["\x27]([^"\x27]*)["\x27]/i) || [])[1] || "";
        if (!teacher && (title || hth)) {
          teacher = title || hth.split(',')[0].trim();
        }
        const text = stripTags(th[1]);
        const dateMatch = text.match(/(\d{2}\.\d{2}(?:\.\d{4})?)/);
        if (dateMatch) {
          dateHeaders.push({ date: dateMatch[1], hth, title });
        }
      }
    }

    const catList = [];
    if (trMatches.length >= 3) {
      const r2 = trMatches[2][0];
      const thCols = [...r2.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)];
      for (const th of thCols) {
        const text = stripTags(th[1]);
        if (text && !text.includes("ПТК") && !text.includes("Підсум") && !text.includes("Всього") && !text.includes("Невиправд")) {
          catList.push(text);
        }
      }
    }

    const tdCells = [...rowHtml.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)];
    const seenAbsenceItemIdx = new Set();
    const seenGradeItemIdx = new Set();

    for (let cellIdx = 0; cellIdx < tdCells.length; cellIdx++) {
      const td = tdCells[cellIdx];
      const attrs = td[1];
      const content = stripTags(td[2]).trim();

      if (attrs.includes("f f2") || (attrs.includes("f2") && !attrs.includes("f1"))) {
        const num = parseInt(content, 10);
        if (!isNaN(num) && num > summaryAbsences) summaryAbsences = num;
      }

      if (attrs.includes("f f1")) {
        const num = parseFloat(content.replace(',', '.'));
        if (!isNaN(num) && num > total) total = num;
      } else if (attrs.includes("data-history") || attrs.includes("data-item")) {
        const itemIdx = parseInt((attrs.match(/data-item=["\x27](\d+)["\x27]/i) || [])[1] || "0", 10);
        const numVal = parseFloat(content.replace(',', '.'));
        const date = dateHeaders[itemIdx - 1]?.date || "";
        const cat = catList[itemIdx - 1] || "Лаб";
        const note = dateHeaders[itemIdx - 1]?.title || "";

        const isAbsence = /^(?:[нnНNhH]|[нnНNhH]\.|\.?[нnНNhH]|[нnНNhH][бbБB]?\/[нnНNhH]?[бbБBпpПP]?|[нnНNhH][бbБBпpПP]|не\s*був|не\s*була|п|пр)$/i.test(content) ||
                          /пропуск|не\s*був|не\s*була/i.test(content) ||
                          /пропуск|не\s*був|propusk|\bnb\b/i.test(attrs);

        if (isAbsence) {
          if (!seenAbsenceItemIdx.has(itemIdx)) {
            seenAbsenceItemIdx.add(itemIdx);
            grades.push({
              category: cat,
              categoryLabel: GRADE_CATEGORIES[cat]?.label || (cat === "Лек" ? "Контроль на лекції" : (cat === "Лаб" ? "Лабораторні роб." : "Практич./Семін. зан.")),
              date,
              value: "Н",
              isAbsence: true,
              note: note || "Пропуск заняття"
            });
          }
        } else if (!isNaN(numVal) && numVal > 0) {
          const gradeKey = `${itemIdx}_${numVal}_${date}`;
          if (!seenGradeItemIdx.has(gradeKey)) {
            seenGradeItemIdx.add(gradeKey);
            grades.push({
              category: cat,
              categoryLabel: GRADE_CATEGORIES[cat]?.label || (cat === "Лек" ? "Контроль на лекції" : (cat === "Лаб" ? "Лабораторні роб." : "Практич./Семін. зан.")),
              date,
              value: numVal,
              isAbsence: false,
              note
            });
          }
        }
      }
    }
    return { matched: true, teacher, grades, total, summaryAbsences };
  }

  return { matched: false };
}

function studyTerm({ year, month, day } = getKyivDateParts()) {
  const first = month >= 9 || month === 1 || (month === 2 && day < 8);
  return { year: month >= 9 ? year : year - 1, semester: first ? 1 : 2 };
}

function planKey(name) {
  return String(name || '').normalize('NFC').toLowerCase()
    .replace(/[\s'’ʼ‘\x60‐‑–—.-]+/gu, '');
}

function isCoursework(subject) {
  return /^курсова\s+робота(?:$|[\s(:-])/iu.test(subject);
}

function currentPlan(data, term = studyTerm()) {
  const plan = data?.studyPlan;
  return plan?.year === term.year && plan.semester === term.semester &&
    plan.checkedAt > 0 && Array.isArray(plan.subjects) && plan.subjects.length &&
    (plan.version === 3 || !plan.subjects.some(s => isCoursework(s.subject))) &&
    data.subjects?.length === plan.subjects.length &&
    plan.subjects.every((row, i) => row.subject === data.subjects[i]?.subject) ? plan : null;
}

// Parse the two sections independently. Electives are listed AFTER both semesters.
function parseStudyPlan(html, term) {
  if (!html || /Access violation|Internal Application Error/i.test(html)) return null;
  const year = stripTags(html).match(/(\d{4})\s*[/–-]\s*(\d{4})\s*навчальн/i);
  if (year && (+year[1] !== term.year || +year[2] !== term.year + 1)) return null;
  let section = 0, completed = false;
  const rows = [], electives = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = Array.from(row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi),
      m => stripTags(m[1]));
    const heading = cells.join(' ');
    const half = heading.match(/^\s*([12])\s*півріччя/i);
    if (half) { section = Number(half[1]); continue; }
    if (/вибірковий\s*компонент/i.test(heading)) { section = 'electives'; continue; }
    if (/^\s*разом/i.test(heading)) {
      if (section === term.semester) completed = true;
      section = 0;
      continue;
    }
    if (!/^\d+\.?$/.test(cells[0]) || !cells[1]) continue;
    if (section === 'electives' && parseInt(cells[2], 10) === term.semester) {
      electives.push({ subject: cells[1], teacher: cells[6], credits: cells[3] });
    } else if (section === term.semester) {
      // The plan distinguishes course work (КР) from a control assignment (Кр).
      const coursework = /(?:^|[,;/+])КР(?:$|[,;/+])/.test((cells[8] || '').replace(/[.\s]/g, ''));
      rows.push({ subject: cells[1], teacher: cells[11], credits: cells[2], coursework });
    }
  }
  const subjects = [], keys = new Set();
  const add = row => {
    const key = planKey(row.subject);
    if (!key || keys.has(key)) return;
    keys.add(key);
    const credits = Number(String(row.credits).replace(',', '.'));
    // Only the coursework row itself can identify a supervisor.
    const coursework = isCoursework(row.subject);
    const supervisor = coursework && /[\p{L}]/u.test(row.teacher || '') ? row.teacher.trim() : '';
    subjects.push({ subject: row.subject, teacher: coursework ? supervisor : row.teacher || '—',
      ...(coursework ? { supervisor } : {}),
      credits: credits > 0 && credits <= 30 ? credits : null });
  };
  let index = 0;
  for (const row of rows) {
    if (/дисциплін[а-яіїєґ]*\s*вільного\s*вибору/i.test(row.subject)) {
      const elective = electives[index++];
      if (!elective) return null;
      add({ ...elective, credits: elective.credits || row.credits });
    } else add(row);
  }
  if (!completed || !rows.length || !subjects.length) return null;
  for (const elective of electives.slice(index)) add(elective);
  // The journal uses a separate generic entry. The parent already carries its ECTS.
  if (rows.some(row => row.coursework) && !subjects.some(s => isCoursework(s.subject))) {
    add({ subject: 'Курсова робота' });
  }
  return { ...term, version: 3, checkedAt: Date.now(), subjects };
}

function parseCourseworkScore(html) {
  const matches = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi), m => stripTags(m[1]));
    const index = cells.findIndex(name => planKey(name) === 'курсоваробота');
    if (index < 0) continue;
    const mark = (cells[index + 2] || '').match(/^(\d{1,3}(?:[.,]\d+)?)\s*(?:\/|$)/);
    matches.push(mark ? Number(mark[1].replace(',', '.')) : null);
  }
  // Without an unambiguous semester, never assign a prior year's grade.
  return matches.length === 1 && matches[0] > 0 && matches[0] <= 100 ? matches[0] : null;
}

function matchPlanOptions(options, plan) {
  const names = new Map(plan.subjects.map(s => [planKey(s.subject), s.subject]));
  const matches = new Map();
  for (const opt of options) {
    const subject = names.get(planKey(opt.text));
    if (!subject) continue;
    // Distinct IDs with identical names cannot be disambiguated by title.
    if (!matches.has(subject)) matches.set(subject, { ...opt, subject });
    else if (matches.get(subject)?.value !== opt.value) matches.set(subject, null);
  }
  return [...matches.values()].filter(Boolean);
}

const GRADE_REQUEST_LIMIT = 46; // Four spare external requests on Workers Free.

async function fetchDekanatGrades(user_name, user_pwd, options = {}) {
  const cachedData = options?.cachedData || null;
  const subreqCounter = options.subreqCounter || { count: 0 };
  const countFetch = () => {
    if (subreqCounter.count >= GRADE_REQUEST_LIMIT) throw new Error('SUBREQUEST_BUDGET');
    subreqCounter.count++;
  };

  countFetch();
  const initRes = await fetch(`${DEKANAT_CLASSMAN_URL}?n=999`, {
    redirect: "manual",
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
    },
    signal: AbortSignal.timeout(7000)
  });
  if (!initRes.ok) throw new Error("DEKANAT_UNAVAILABLE");

  let cookieJar = parseCookiesFromHeaders(initRes.headers);

  const initBuf = await initRes.arrayBuffer();
  const initHtml = win1251Decoder.decode(initBuf);

  const actionMatch = initHtml.match(/action=["\x27]([^"\x27]+)["\x27]/i);
  const tMatch = initHtml.match(/name=["\x27]t["\x27][^>]*value=["\x27]([^"\x27]*)["\x27]/i);
  const actionUrl = actionMatch
    ? (actionMatch[1].startsWith("http") ? actionMatch[1] : "https://dekanat.lnu.edu.ua/cgi-bin/" + actionMatch[1].replace("./", "").replace(/&amp;/g, "&"))
    : `${DEKANAT_CLASSMAN_URL}?n=1`;
  const tVal = tMatch ? tMatch[1] : "";

  const formBody = encodeForm({
    user_name: String(user_name).trim(),
    user_pwd: String(user_pwd).trim(),
    n: "1",
    rout: "",
    t: tVal,
    butsubm: "Увійти"
  });

  countFetch();
  let postRes = await fetch(actionUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Referer": `${DEKANAT_CLASSMAN_URL}?n=999`,
      "User-Agent": 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      ...(cookieJar.size ? { "Cookie": jarToCookieHeader(cookieJar) } : {})
    },
    body: formBody,
    redirect: "manual",
    signal: AbortSignal.timeout(7000)
  });

  cookieJar = parseCookiesFromHeaders(postRes.headers, cookieJar);

  let currentUrl = actionUrl;
  let postHtml = "";

  // Follow redirects (301, 302, 303, 307) up to 4 times with manual cookies
  let redirectCount = 0;
  while ((postRes.status === 301 || postRes.status === 302 || postRes.status === 303 || postRes.status === 307) && redirectCount < 4) {
    redirectCount++;
    const loc = postRes.headers.get("location");
    if (!loc) break;
    currentUrl = loc.startsWith("http") ? loc : "https://dekanat.lnu.edu.ua/cgi-bin/" + loc.replace("./", "").replace(/&amp;/g, "&");

    countFetch();
    postRes = await fetch(currentUrl, {
      headers: {
        "Referer": actionUrl,
        "User-Agent": 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        ...(cookieJar.size ? { "Cookie": jarToCookieHeader(cookieJar) } : {})
      },
      redirect: "manual",
      signal: AbortSignal.timeout(7000)
    });
    cookieJar = parseCookiesFromHeaders(postRes.headers, cookieJar);
  }

  const postBuf = await postRes.arrayBuffer();
  postHtml = win1251Decoder.decode(postBuf);

  if (/Ви невірно вказали Прізвище або № залікової книжки/i.test(postHtml)) {
    throw new Error("AUTH_INVALID_CREDENTIALS");
  }

  if (/Access violation/i.test(postHtml) || /Internal Application Error/i.test(postHtml)) {
    throw new Error("DEKANAT_SERVER_ERROR");
  }

  const sesIdInUrl = (currentUrl.match(/sesID=([^&"'\x27]+)/i) || [])[1];
  const sesIdInHtml = (postHtml.match(/name=["\x27]sesID["\x27][^>]*value=["\x27]([^"\x27]+)["\x27]/i) || postHtml.match(/sesID=([^&"'\x27]+)/i) || [])[1];
  const sesID = sesIdInUrl || sesIdInHtml || cookieJar.get("sesID") || cookieJar.get("SESID") || "";
  if (sesID) {
    cookieJar.set("sesID", sesID);
  }

  // Student dossier & info from home page
  const studentName = extractStudentName(postHtml, user_name);
  const homeDossier = extractStudentDossier(postHtml, "", user_name);
  if (cachedData?.dossier) {
    for (const [k, v] of Object.entries(cachedData.dossier)) {
      if (!homeDossier[k] && v) homeDossier[k] = v;
    }
  }
  let grp = homeDossier.group || cachedData?.group || "";
  let curCourse = homeDossier.course || "";

  const term = studyTerm();
  const targetHlf = term.semester === 1 ? "0" : "1";
  const previousPlan = currentPlan(cachedData, term);
  let studyPlan = previousPlan;
  if (previousPlan?.version !== 3 || options.refreshPlan || Date.now() - previousPlan.checkedAt >= 86400000) {
    try {
      const allLinks = [...postHtml.matchAll(/<a\b[^>]*href=["\x27]([^"'\x27]+)["\x27][^>]*>([\s\S]*?)<\/a>/gi)];
      const planLink = allLinks.find(m => /індивідуальний\s*навчальний\s*план/i.test(m[2]));
      const planUrl = planLink
        ? planLink[1].replace(/&amp;/g, '&')
        : `html_doc.cgi?actions=140&varZv=1014&sesID=${sesID}`;
      const resolved = new URL(planUrl, DEKANAT_CLASSMAN_URL);
      if (resolved.origin !== new URL(DEKANAT_CLASSMAN_URL).origin) throw new Error('INVALID_PLAN_URL');
      countFetch();
      const pRes = await fetch(resolved.href, {
        redirect: "manual",
        headers: {
          "Referer": currentUrl,
          "User-Agent": 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
          ...(cookieJar.size ? { "Cookie": jarToCookieHeader(cookieJar) } : {})
        },
        signal: AbortSignal.timeout(6000)
      });
      if (pRes.ok) {
        const pBuf = await pRes.arrayBuffer();
        studyPlan = parseStudyPlan(win1251Decoder.decode(pBuf), term) || previousPlan;
      }
    } catch {
      // Only the same student's verified plan for this term may be reused.
    }
  }
  if (!studyPlan) throw new Error('STUDY_PLAN_UNAVAILABLE');

  const previous = new Map((previousPlan ? cachedData.subjects : []).map(s => [planKey(s.subject), s]));
  const subjectMap = new Map();
  for (const row of studyPlan.subjects) {
    const old = previous.get(planKey(row.subject));
    subjectMap.set(row.subject, {
      ...row, total: old?.total || 0, ects: old?.ects || '',
      grades: old?.grades || [], absencesCount: old?.absencesCount || 0
    });
  }

  let failedSubjectCount = 0;
  const applyParsedSubject = (opt, parsed) => {
    if (!parsed || !parsed.matched) return;
    const { teacher, grades, summaryAbsences } = parsed;
    let total = parsed.total || 0;

    const sumGrades = grades.reduce((acc, g) => (!g.isAbsence && typeof g.value === 'number') ? acc + g.value : acc, 0);
    if (total === 0 && sumGrades > 0) {
      total = Math.round(sumGrades * 10) / 10;
    }

    let ects = "";
    if (total >= 90) ects = "A";
    else if (total >= 81) ects = "B";
    else if (total >= 71) ects = "C";
    else if (total >= 61) ects = "D";
    else if (total >= 51) ects = "E";
    else if (total >= 35) ects = "FX";
    else if (total > 0) ects = "F";

    const calculatedAbsences = grades.filter(g => g.isAbsence || g.value === 'Н' || g.value === 'н').length;
    const absencesCount = Math.max(calculatedAbsences, summaryAbsences);

    if (summaryAbsences > calculatedAbsences) {
      const diff = summaryAbsences - calculatedAbsences;
      for (let k = 0; k < diff; k++) {
        grades.push({
          category: "Пропуск",
          categoryLabel: "Невиправданий пропуск",
          date: "",
          value: "Н",
          isAbsence: true,
          note: "Пропуск заняття"
        });
      }
    }

    const targetKey = opt.subject;
    const existing = subjectMap.get(targetKey);
    if (!existing) return;
    if (targetKey === 'Курсова робота' && !grades.some(g => !g.isAbsence)) {
      if (!total && existing.grades.some(g => g.fromSemester)) return;
      if (total > 0) grades.push({ category: 'КР', categoryLabel: 'Курсова робота',
        date: '', value: total, isAbsence: false });
    }
    subjectMap.set(targetKey, {
      subject: targetKey,
      ...(isCoursework(targetKey)
        ? { teacher: existing.supervisor, supervisor: existing.supervisor }
        : { teacher: teacher || existing.teacher || "—" }),
      credits: existing.credits || null,
      total: total > 0 ? total : (existing.total || 0),
      ects: ects || existing.ects || "",
      grades,
      absencesCount
    });
  };

  // 2. Fetch current semester disciplines and grades from n=7 (Поточна успішність)
  const n7Url = `https://dekanat.lnu.edu.ua/cgi-bin/classman.cgi?n=7${sesID ? '&sesID=' + sesID : ''}`;
  let n7Html = "";
  try {
    countFetch();
    const n7Res = await fetch(n7Url, {
      redirect: "manual",
      headers: {
        "Referer": currentUrl,
        "User-Agent": 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        ...(cookieJar.size ? { "Cookie": jarToCookieHeader(cookieJar) } : {})
      },
      signal: AbortSignal.timeout(7000)
    });
    if (n7Res.ok) {
      cookieJar = parseCookiesFromHeaders(n7Res.headers, cookieJar);
      const n7Buf = await n7Res.arrayBuffer();
      n7Html = win1251Decoder.decode(n7Buf);
    }
  } catch (e) {}

  if (n7Html) {
    const n7GrpMatch = n7Html.match(/name=["\x27]grp["\x27][^>]*value=["\x27]([^"\x27]*)["\x27]/i);
    const n7CurCourseMatch = n7Html.match(/name=["\x27]curCourse["\x27][^>]*value=["\x27]([^"\x27]*)["\x27]/i);
    if (n7GrpMatch && n7GrpMatch[1]) grp = n7GrpMatch[1].trim();
    if (n7CurCourseMatch && n7CurCourseMatch[1]) curCourse = n7CurCourseMatch[1].trim();

    const prtSelect = (n7Html.match(/<select\b[^>]*name=["\x27]prt["\x27][\s\S]*?<\/select>/i) || [])[0];
    const options = [...(prtSelect || "").matchAll(/<option\b[^>]*value=["\x27]([^"\x27]*)["\x27][^>]*>([\s\S]*?)<\/option>/gi)]
      .map(o => ({ value: o[1], text: stripTags(o[2]) }))
      .filter(o => o.value && o.value !== "-1");

    const surnameClean = String(user_name).trim().split(/\s+/)[0];
    const escSurname = surnameClean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const allowed = matchPlanOptions(options, studyPlan);
    if (!options.length) failedSubjectCount++;

    // Parse the already-selected discipline directly from n7Html (saves 1 subrequest per user!)
    let preParsedValue = null;
    const selOptMatch = (prtSelect || '').match(/<option\b[^>]*value=["\x27]([^"\x27]*)["\x27][^>]*\bselected\b[^>]*>([\s\S]*?)<\/option>/i)
      || (prtSelect || '').match(/<option\b[^>]*\bselected\b[^>]*value=["\x27]([^"\x27]*)["\x27][^>]*>([\s\S]*?)<\/option>/i);
    const preOpt = allowed.find(opt => opt.value === selOptMatch?.[1]);
    if (preOpt && (n7Html.includes('id="mMarksStudent"') || n7Html.includes('id="mMarks"'))) {
      const parsedPre = parseSubjectMarksHtml(n7Html, preOpt.text, escSurname);
      if (parsedPre.matched) {
        applyParsedSubject(preOpt, parsedPre);
        preParsedValue = preOpt.value;
      }
    }

    const optionsToFetch = allowed.filter(opt => opt.value !== preParsedValue);

    const n7PostUrl = `https://dekanat.lnu.edu.ua/cgi-bin/classman.cgi?sesID=${sesID}`;
    const BATCH_SIZE = 4;

    for (let i = 0; i < optionsToFetch.length; i += BATCH_SIZE) {
      const batch = optionsToFetch.slice(i, i + BATCH_SIZE);
      const batchPromises = batch.map(async (opt) => {
        const body = encodeForm({
          grp,
          curCourse,
          n: "7",
          sesID,
          prt: opt.value,
          m: "-1", // За весь період
          hlf: targetHlf,
          modeView: "0",
          grade: "0"
        });

        try {
          countFetch();
          const res = await fetch(n7PostUrl, {
            redirect: "manual",
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Referer": n7Url,
              "User-Agent": 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
              ...(cookieJar.size ? { "Cookie": jarToCookieHeader(cookieJar) } : {})
            },
            body,
            signal: AbortSignal.timeout(6000)
          });
          if (!res.ok) return { opt, html: null, failed: true };
          const buf = await res.arrayBuffer();
          const html = win1251Decoder.decode(buf);
          return { opt, html, failed: /Access violation|Internal Application Error/i.test(html) };
        } catch (e) {
          return { opt, html: null, failed: true };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      for (const item of batchResults) {
        if (!item || item.failed || !item.html) {
          failedSubjectCount++;
          continue;
        }
        const parsed = parseSubjectMarksHtml(item.html, item.opt.text, escSurname);
        if (parsed.matched) {
          applyParsedSubject(item.opt, parsed);
        }
      }
    }
  } else {
    failedSubjectCount++;
  }

  // Some students get only the final mark, with no current journal entries.
  const course = subjectMap.get('Курсова робота');
  if (course && n7Html && (!course.total || course.grades.some(g => g.fromSemester))) {
    try {
      countFetch();
      const summary = await fetch(`${DEKANAT_CLASSMAN_URL}?n=6&typeView=4&action=20&idtype=0&sesID=${encodeURIComponent(sesID)}`, {
        redirect: "manual",
        headers: { Referer: n7Url, Cookie: jarToCookieHeader(cookieJar) },
        signal: AbortSignal.timeout(6000)
      });
      if (!summary.ok) throw new Error('SEMESTER_SUMMARY_UNAVAILABLE');
      const score = parseCourseworkScore(win1251Decoder.decode(await summary.arrayBuffer()));
      if (score !== null) {
        applyParsedSubject({ subject: course.subject }, {
          matched: true, total: score, summaryAbsences: 0,
          grades: [...course.grades.filter(g => g.isAbsence), { fromSemester: true, category: 'КР', categoryLabel: 'Курсова робота',
            date: '', value: score, isAbsence: false }]
        });
      }
    } catch {
      failedSubjectCount++;
    }
  }

  const subjects = [...subjectMap.values()];

  // 3. Calculate simple average and ECTS-weighted scholarship rating over graded subjects
  const gradedSubjects = subjects.filter(s => s.total > 0);
  const average = gradedSubjects.length
    ? (gradedSubjects.reduce((sum, s) => sum + s.total, 0) / gradedSubjects.length).toFixed(1)
    : "0.0";

  let weightedSum = 0;
  let totalCredits = 0;
  for (const s of gradedSubjects) {
    const cr = Number(s.credits) || 0;
    if (cr > 0) {
      weightedSum += s.total * cr;
      totalCredits += cr;
    }
  }
  const weightedAverage = totalCredits > 0 ? (weightedSum / totalCredits).toFixed(2) : null;

  // Merge dossier
  if (!homeDossier.group && grp) homeDossier.group = grp;
  if (!homeDossier.course && curCourse) homeDossier.course = curCourse;
  if (studentName && (!homeDossier.studentName || homeDossier.studentName === "Студент")) {
    homeDossier.studentName = studentName;
  }

  const totalAbsences = subjects.reduce((sum, s) => sum + (s.absencesCount || 0), 0);

  return {
    studentName: homeDossier.studentName || studentName,
    group: grp || homeDossier.group || "",
    dossier: homeDossier,
    subjects,
    average,
    weightedAverage,
    totalAbsences,
    studyPlan,
    absencesVersion: 2,
    partialFetch: failedSubjectCount > 0
  };
}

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
  } catch {}
  return new Set();
}

async function saveUserKnownGradeKeys(kv, userId, keysSet) {
  if (!kv || !userId || !keysSet) return;
  try {
    const arr = Array.from(keysSet).slice(-600);
    await globalSafeKvPut(kv, `dekanat_known_grades:${userId}`, JSON.stringify(arr), { expirationTtl: 180 * 86400 });
  } catch {}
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

const VAPID_PUBLIC_KEY = 'BIGiiNJ-SzM7gdMnFLPIpySCGC_RvIJftGtL7VovBhE3o9cTozfwE74_4Vuq466d6sYV7orJPgMYqrdo90dAyMw';
const FALLBACK_VAPID_PRIVATE_KEY = 'Ec3_zxFzT4DUgczzFz4YuTtGWSsbseUi08L5DIbLw4U';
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
  const pubKeyStr = env?.VAPID_PUBLIC_KEY || VAPID_PUBLIC_KEY;
  const privKeyStr = env?.VAPID_PRIVATE_KEY || FALLBACK_VAPID_PRIVATE_KEY;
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

async function sendWebPushNotification(env, subscription, payload, subKeys = []) {
  if (!subscription || !subscription.endpoint) return { ok: false, error: 'No endpoint' };
  try {
    const endpointUrl = new URL(subscription.endpoint);
    const audience = endpointUrl.origin;
    const pubKeyStr = env?.VAPID_PUBLIC_KEY || VAPID_PUBLIC_KEY;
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

async function verifyTelegramWidgetAuth(authObj, botToken) {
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
  const secret = env?.ENCRYPTION_KEY || env?.BOT_TOKEN || 'sitetg-fallback-local-key';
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
    return JSON.stringify(credsObj);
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
  if (!env?.BOT_TOKEN) return true;
  const verified = await resolveVerifiedUser(body, request, env);
  if (verified && String(verified.id) === String(targetUid)) return true;
  if (body?.dekanatToken) {
    const dk = await verifyDekanatToken(body.dekanatToken, targetUid, env);
    if (dk) return true;
  }
  return false;
}

async function verifyAdminAccess(body, request, env) {
  const adminId = String(env?.ADMIN_USER_ID || '918235475').trim();
  const verifiedUser = await resolveVerifiedUser(body, request, env);
  if (verifiedUser) {
    if (String(verifiedUser.id) === adminId || verifiedUser.username === 'xmice') {
      return true;
    }
  }
  const url = request ? new URL(request.url) : null;
  const adminPass = body?.adminPass || url?.searchParams.get('key') || request?.headers?.get('X-Admin-Password') || '';
  if (adminPass) {
    const broadcastPass = env?.BROADCAST_PASSWORD;
    if (broadcastPass && timingSafeEqualStr(String(adminPass), String(broadcastPass))) {
      return true;
    }
    try {
      const adminPassHash = 'd16e394090d88753b438e3285c7843113a67729ff93f0994d30cd80faa36f6ee';
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(adminPass)));
      const hashHex = bufToHex(buf);
      if (timingSafeEqualStr(hashHex, adminPassHash)) return true;
    } catch {}
  }
  return false;
}

async function fetchAllFirestoreUsers(fbApiKey, maxPages = 10) {
  if (!fbApiKey) return [];
  const docs = [];
  let pageToken = '';
  for (let p = 0; p < maxPages; p++) {
    const url = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users?pageSize=300&key=${fbApiKey}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) break;
    const data = await res.json();
    if (Array.isArray(data.documents)) docs.push(...data.documents);
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return docs;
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
      let rawSub = await globalSafeKvGet(env.PREFS_KV, `push_sub:${tgChatId}`);
      if (!rawSub) {
        const credsRaw = await globalSafeKvGet(env.PREFS_KV, `dekanat_creds:${tgChatId}`);
        const dec = await decryptDekanatCreds(credsRaw, env);
        if (dec?.creds?.user_name) {
          rawSub = await globalSafeKvGet(env.PREFS_KV, `push_sub:${String(dec.creds.user_name).trim().toLowerCase()}`);
        }
      }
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
        if (newGradeInfo?.userName) keysToClean.push(`push_sub:${String(newGradeInfo.userName).trim().toLowerCase()}`);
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

    if (!user_name || !user_pwd) {
      return json({ ok: false, error: 'Вкажіть прізвище та пароль (№ залікової книжки)' }, 400);
    }

    try {
      const parsedData = await fetchDekanatGrades(user_name, user_pwd);
      const dekanatToken = await signDekanatToken(userId || 'local', user_name, env);

      if (userId) {
        const sUid = String(userId);
        memoryDekanatCreds.set(sUid, { user_name, user_pwd });
        memoryDekanatCache.set(sUid, { ts: Date.now(), data: parsedData });
      }

      if (kv && userId && !checkKvBlocked()) {
        const encryptedCreds = await encryptDekanatCreds({ user_name, user_pwd }, env);
        await globalSafeKvPut(kv, `dekanat_creds:${userId}`, encryptedCreds);
        await updateDekanatCredsIndex(kv, userId, 'add');
        await globalSafeKvPut(kv, `dekanat_cache:${userId}`, JSON.stringify({ ts: Date.now(), data: parsedData }));
        const initialKeys = collectAllGradeKeys(parsedData.subjects);
        await saveUserKnownGradeKeys(kv, userId, initialKeys);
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

    // Prevent IDOR: if caller did not supply user_pwd, verify ownership of userId via token/initData
    if (!user_pwd) {
      if (!sUid) return json({ ok: false, error: 'NO_CREDENTIALS' }, 401);
      const authorized = await verifyUserAccess(sUid, body, request, env);
      if (!authorized) {
        return json({ ok: false, error: 'AUTH_REQUIRED' }, 401);
      }
    }

    let cached = sUid ? memoryDekanatCache.get(sUid) : null;
    if ((!cached || forceRefresh) && kv && userId && !checkKvBlocked()) {
      try {
        const rawCache = await globalSafeKvGet(kv, `dekanat_cache:${userId}`);
        if (rawCache) {
          const stored = JSON.parse(rawCache);
          if (!cached || stored?.ts >= cached.ts) cached = stored;
          if (cached && sUid) memoryDekanatCache.set(sUid, cached);
        }
      } catch {}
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
    const CACHE_TTL_MS = 15 * 60 * 1000;
    if (!body.user_pwd && !forceRefresh && cached && cached.data && cached.data.absencesVersion === 2 && (Date.now() - (cached.ts || 0) < CACHE_TTL_MS)) {
      return json({
        ok: true,
        data: cached.data,
        dekanatToken,
        cached: true,
        lastSync: cached.ts
      });
    }

    try {
      const subreqCounter = { count: 0 };
      const freshData = await fetchDekanatGrades(user_name, user_pwd, {
        subreqCounter, cachedData: cached?.data, refreshPlan: Boolean(forceRefresh)
      });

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

      return json({
        ok: true,
        data: freshData,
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
          data: cached.data,
          dekanatToken,
          cached: true,
          offline: true,
          lastSync: cached.ts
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
      const okAuth = await verifyUserAccess(userId, body, request, env);
      if (!okAuth) return json({ ok: false, error: 'Unauthorized' }, 403);
      const sUid = String(userId);
      memoryDekanatCreds.delete(sUid);
      memoryDekanatCache.delete(sUid);
      memoryDekanatLastChecked.delete(sUid);
      if (kv && !checkKvBlocked()) {
        await globalSafeKvDelete(kv, `dekanat_creds:${userId}`);
        await globalSafeKvDelete(kv, `dekanat_cache:${userId}`);
        await updateDekanatCredsIndex(kv, userId, 'remove');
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
      const okAuth = await verifyUserAccess(userId, body, request, env);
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
    const enabled = await areNotifsEnabled(env, userId);
    return json({ ok: true, notifsEnabled: enabled });
  }

  // 6. POST/GET /dekanat/cron-run (protected admin trigger)
  if (url.pathname === '/dekanat/cron-run' && (request.method === 'POST' || request.method === 'GET')) {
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
    return json({ ...res, lastCronTrigger: lastRun });
  }

  // 7. POST/GET /dekanat/test-notify (protected admin trigger)
  if (url.pathname === '/dekanat/test-notify' && (request.method === 'POST' || request.method === 'GET')) {
    let body = {};
    if (request.method === 'POST') { try { body = await request.json(); } catch {} }
    if (!(await verifyAdminAccess(body, request, env))) {
      return json({ ok: false, error: 'Unauthorized' }, 403);
    }
    const targetId = url.searchParams.get('userId') || String(env?.ADMIN_USER_ID || '918235475');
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
    return json({ publicKey: env?.VAPID_PUBLIC_KEY || VAPID_PUBLIC_KEY });
  }

  // POST /push/subscribe
  if (url.pathname === '/push/subscribe' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
    const { userId, userName, subscription } = body || {};
    if (!subscription || !subscription.endpoint) {
      return json({ error: 'Missing subscription' }, 400);
    }
    const uid = userId ? String(userId) : 'anon';
    if (kv && !checkKvBlocked()) {
      await globalSafeKvPut(kv, `push_sub:${uid}`, JSON.stringify(subscription), { expirationTtl: 31536000 });
      if (userName && String(userName).trim()) {
        await globalSafeKvPut(kv, `push_sub:${String(userName).trim().toLowerCase()}`, JSON.stringify(subscription), { expirationTtl: 31536000 });
      }
    }
    return json({ ok: true });
  }

  // POST /push/unsubscribe
  if (url.pathname === '/push/unsubscribe' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { body = {}; }
    const { userId, userName } = body || {};
    const uid = userId ? String(userId) : 'anon';
    if (kv && !checkKvBlocked()) {
      await globalSafeKvDelete(kv, `push_sub:${uid}`);
      if (userName && String(userName).trim()) {
        await globalSafeKvDelete(kv, `push_sub:${String(userName).trim().toLowerCase()}`);
      }
    }
    return json({ ok: true });
  }

  // POST /push/test
  if (url.pathname === '/push/test' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { body = {}; }
    const { userId, userName, subscription } = body || {};
    let sub = subscription;
    if (!sub && userId && kv) {
      const raw = await globalSafeKvGet(kv, `push_sub:${userId}`);
      if (raw) sub = JSON.parse(raw);
    }
    if (!sub && userName && kv) {
      const raw = await globalSafeKvGet(kv, `push_sub:${String(userName).trim().toLowerCase()}`);
      if (raw) sub = JSON.parse(raw);
    }
    if (!sub) return json({ ok: false, error: 'No subscription found' }, 404);

    const keysToClean = [];
    if (userId) keysToClean.push(`push_sub:${userId}`);
    if (userName) keysToClean.push(`push_sub:${String(userName).trim().toLowerCase()}`);
    const pushResult = await sendWebPushNotification(env, sub, {
      title: 'Розклад ФЕП | Деканат',
      body: '🔔 Тестове сповіщення успішно налаштовано на твоєму iPhone!',
      url: './#grades'
    }, keysToClean);
    return json({ ok: pushResult.ok, pushResult, endpoint: sub.endpoint });
  }

  // GET /push/list (protected admin endpoint)
  if (url.pathname === '/push/list' && request.method === 'GET') {
    if (!(await verifyAdminAccess({}, request, env))) {
      return json({ error: 'Unauthorized' }, 403);
    }
    if (!kv) return json({ keys: [] });
    const listed = await kv.list({ prefix: 'push_sub:' });
    return json({ keys: (listed.keys || []).map(k => k.name) });
  }

  return json({ error: 'Not found' }, 404);
}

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

const DEFAULT_FIREBASE_API_KEY = "AIzaSyBH8JKNOBWTjxSIiHNVI8LiwK8u9sPyVTo";

function getFirestoreApiKey(env) {
  return env?.FIREBASE_API_KEY || DEFAULT_FIREBASE_API_KEY;
}

function normGroup(g) {
  if (!g) return "";
  let s = String(g).trim().toLowerCase();
  s = s.replace(/феп/g, "fep")
       .replace(/фес/g, "fes")
       .replace(/феі/g, "fei")
       .replace(/фем/g, "fem")
       .replace(/фел/g, "fel")
       .replace(/жрн/g, "zhrn")
       .replace(/юрд/g, "yurd")
       .replace(/екп/g, "ekp");
  s = s.replace(/[\s\-_]/g, "");
  s = s.replace(/[сcs]$/g, "");
  return s;
}

// In-memory stores for auth linking
const memoryCodeTokens = new Map(); // code -> { status, userData, expiresAt }
const memoryLinkTokens = new Map(); // token -> { userData, expiresAt }

async function storeAuthCode(code, statusOrData, ttlSeconds = 600, env = null) {
  const expiresAt = Date.now() + ttlSeconds * 1000;
  const isConfirmed = typeof statusOrData === "object" && statusOrData !== null;
  const status = isConfirmed ? "confirmed" : String(statusOrData);
  const userDataStr = isConfirmed ? JSON.stringify(statusOrData) : "";

  // 1. RAM store
  memoryCodeTokens.set(code, {
    status,
    userData: userDataStr,
    expiresAt,
  });

  // 2. Safe KV store
  if (env?.PREFS_KV) {
    const kvVal = isConfirmed ? userDataStr : status;
    await globalSafeKvPut(env.PREFS_KV, `code_token:${code}`, kvVal, { expirationTtl: ttlSeconds });
  }

  // 3. Firestore store (cross-edge persistent, generous free quotas)
  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/auth_codes/${code}?key=${apiKey}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fields: {
              status: { stringValue: status },
              userData: { stringValue: userDataStr },
              expiresAt: { integerValue: String(expiresAt) },
            },
          }),
        }
      );
    } catch (e) {
      console.warn("storeAuthCode Firestore write error:", e);
    }
  }
}

async function getAuthCode(code, env = null) {
  const now = Date.now();

  // 1. Check RAM — only return immediately if already confirmed
  if (memoryCodeTokens.has(code)) {
    const item = memoryCodeTokens.get(code);
    if (item && item.expiresAt > now) {
      if (item.status === "confirmed") {
        return item;
      }
    } else {
      memoryCodeTokens.delete(code);
    }
  }

  // 2. Check KV for confirmed state
  if (env?.PREFS_KV && !checkKvBlocked()) {
    try {
      const raw = await globalSafeKvGet(env.PREFS_KV, `code_token:${code}`);
      if (raw && raw !== "__pending__") {
        const item = { status: "confirmed", userData: raw, expiresAt: now + 600000 };
        memoryCodeTokens.set(code, item);
        return item;
      }
    } catch {}
  }

  // 3. Check Firestore (authoritative cross-isolate state)
  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      const res = await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/auth_codes/${code}?key=${apiKey}`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (res.ok) {
        const data = await res.json();
        const exp = Number(data?.fields?.expiresAt?.integerValue || 0);
        if (exp > now || exp === 0) {
          const status = data?.fields?.status?.stringValue || "";
          const userData = data?.fields?.userData?.stringValue || "";
          const item = { status, userData, expiresAt: exp || (now + 600000) };
          if (status === "confirmed") {
            memoryCodeTokens.set(code, item);
          }
          return item;
        }
      }
    } catch (e) {
      console.warn("getAuthCode Firestore read error:", e);
    }
  }

  // 4. If neither KV nor Firestore has confirmed, fallback to pending from RAM or KV
  if (memoryCodeTokens.has(code)) {
    const item = memoryCodeTokens.get(code);
    if (item && item.expiresAt > now) return item;
  }

  if (env?.PREFS_KV && !checkKvBlocked()) {
    try {
      const raw = await globalSafeKvGet(env.PREFS_KV, `code_token:${code}`);
      if (raw === "__pending__") {
        return { status: "__pending__", userData: "", expiresAt: now + 600000 };
      }
    } catch {}
  }

  return null;
}

async function deleteAuthCode(code, env = null) {
  memoryCodeTokens.delete(code);
  if (env?.PREFS_KV) {
    await globalSafeKvDelete(env.PREFS_KV, `code_token:${code}`);
  }
  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/auth_codes/${code}?key=${apiKey}`,
        { method: "DELETE" }
      );
    } catch {}
  }
}

async function storeLinkToken(token, userDataObj, ttlSeconds = 600, env = null) {
  const expiresAt = Date.now() + ttlSeconds * 1000;
  const userDataStr = typeof userDataObj === "string" ? userDataObj : JSON.stringify(userDataObj);
  memoryLinkTokens.set(token, { userData: userDataStr, expiresAt });
  if (env?.PREFS_KV) {
    await globalSafeKvPut(env.PREFS_KV, `link_token:${token}`, userDataStr, { expirationTtl: ttlSeconds });
  }

  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/link_tokens/${token}?key=${apiKey}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fields: {
              userData: { stringValue: userDataStr },
              expiresAt: { integerValue: String(expiresAt) },
            },
          }),
        }
      );
    } catch {}
  }
}

async function getLinkToken(token, env = null) {
  const now = Date.now();
  if (memoryLinkTokens.has(token)) {
    const item = memoryLinkTokens.get(token);
    if (item.expiresAt > now) return item.userData;
    memoryLinkTokens.delete(token);
  }

  if (env?.PREFS_KV && !checkKvBlocked()) {
    try {
      const raw = await globalSafeKvGet(env.PREFS_KV, `link_token:${token}`);
      if (raw) return raw;
    } catch {}
  }

  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      const res = await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/link_tokens/${token}?key=${apiKey}`
      );
      if (res.ok) {
        const data = await res.json();
        const exp = Number(data?.fields?.expiresAt?.integerValue || 0);
        if (exp > now || exp === 0) {
          const userData = data?.fields?.userData?.stringValue || "";
          if (userData) {
            memoryLinkTokens.set(token, { userData, expiresAt: exp || (now + 600000) });
            return userData;
          }
        }
      }
    } catch {}
  }

  return null;
}

async function deleteLinkToken(token, env = null) {
  memoryLinkTokens.delete(token);
  if (env?.PREFS_KV && !checkKvBlocked()) {
    await globalSafeKvDelete(env.PREFS_KV, `link_token:${token}`);
  }
  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/link_tokens/${token}?key=${apiKey}`,
        { method: "DELETE" }
      );
    } catch {}
  }
}

async function storeSupMessage(msgId, targetUserId, env = null) {
  if (!msgId || !targetUserId) return;
  const sMsgId = String(msgId);
  const sUserId = String(targetUserId);
  memorySupMessages.set(sMsgId, sUserId);

  if (env?.PREFS_KV && !checkKvBlocked()) {
    await globalSafeKvPut(env.PREFS_KV, `sup:${sMsgId}`, sUserId, { expirationTtl: 604800 });
  }

  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/sup_messages/${sMsgId}?key=${apiKey}`,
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

  const apiKey = getFirestoreApiKey(env);
  if (apiKey) {
    try {
      const res = await fetch(
        `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/sup_messages/${sMsgId}?key=${apiKey}`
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: CORS_HEADERS,
      });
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
          photo_url: verified.photo_url || (env.WORKER_URL ? `${env.WORKER_URL}/avatar/${verified.id}` : ""),
          sessionToken
        }
      });
    }

    // --- /auth endpoint for browser URL links (?tg_token=...) ---
    if (url.pathname === "/auth" && request.method === "GET") {
      const token = url.searchParams.get("token");
      if (!token) {
        return new Response(JSON.stringify({ error: "Missing token" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      }

      try {
        const raw = await getLinkToken(token, env);
        if (!raw) {
          return new Response(JSON.stringify({ error: "Token not found or expired" }), {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              ...CORS_HEADERS,
            },
          });
        }

        await deleteLinkToken(token, env);
        let outStr = raw;
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.id && !parsed.sessionToken) {
            parsed.sessionToken = await signSessionToken(parsed.id, parsed.username || "", env);
            outStr = JSON.stringify(parsed);
          }
        } catch {}

        return new Response(outStr, {
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
          },
        });
      } catch (e) {
        console.error("Auth endpoint error:", e);
        return new Response(JSON.stringify({ error: "Internal error" }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      }
    }

    // --- /gen-code: Web site initiates link request by generating a 6-digit code ---
    if (url.pathname === "/gen-code" && request.method === "POST") {
      let body;
      try { body = await request.json(); }
      catch {
        return new Response(JSON.stringify({ error: "Bad JSON" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      }

      const code = String(body?.code ?? "").trim();
      if (!/^\d{6}$/.test(code)) {
        return new Response(JSON.stringify({ error: "Invalid code format" }), {
          status: 400,
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
          },
        });
      }

      try {
        await storeAuthCode(code, "__pending__", 600, env);
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
          },
        });
      } catch (e) {
        console.error("gen-code endpoint error:", e);
        return new Response(JSON.stringify({ error: "Internal error" }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      }
    }

    // --- /auth-code: Web site polls this endpoint to check if code has been confirmed by user in Telegram ---
    if (url.pathname === "/auth-code" && request.method === "GET") {
      const code = url.searchParams.get("code");
      if (!code || !/^\d{6}$/.test(String(code).trim())) {
        return new Response(JSON.stringify({ error: "Bad code" }), {
          status: 400,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      }

      const cleanCode = String(code).trim();
      try {
        const item = await getAuthCode(cleanCode, env);
        if (!item || item.status === "__pending__" || !item.userData) {
          return new Response(JSON.stringify({ error: "Code not found or not confirmed" }), {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              ...CORS_HEADERS,
            },
          });
        }

        // Successfully confirmed! Attach signed sessionToken and return user profile.
        let outStr = item.userData;
        try {
          const parsed = JSON.parse(item.userData);
          if (parsed && parsed.id && !parsed.sessionToken) {
            parsed.sessionToken = await signSessionToken(parsed.id, parsed.username || "", env);
            outStr = JSON.stringify(parsed);
          }
        } catch {}
        return new Response(outStr, {
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
          },
        });
      } catch (e) {
        console.error("auth-code endpoint error:", e);
        return new Response(JSON.stringify({ error: "Internal error" }), {
          status: 500,
          headers: { "Content-Type": "application/json", ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname.startsWith("/avatar/")) {
      const userId = url.pathname.split("/")[2];
      const token = env.BOT_TOKEN;
      if (!userId || !token) return new Response("Not found", { status: 404 });

      // 1. Instant RAM Cache for avatar (0ms)
      if (memoryAvatarCache.has(userId)) {
        const cached = memoryAvatarCache.get(userId);
        if (cached && (Date.now() - (cached.ts || 0) < 3600000)) {
          return new Response(cached.buffer, {
            headers: {
              "Content-Type": cached.contentType || "image/jpeg",
              "Cache-Control": "public, max-age=3600, s-maxage=21600",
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
            "Cache-Control": "public, max-age=3600, s-maxage=21600",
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

        if (memoryUserSyncCache.has(uid)) {
          return jsonRes({ ok: true, data: memoryUserSyncCache.get(uid) });
        }

        if (kv && !checkKvBlocked()) {
          try {
            const raw = await globalSafeKvGet(kv, `user_sync:${uid}`);
            const parsed = raw ? JSON.parse(raw) : null;
            if (parsed) memoryUserSyncCache.set(uid, parsed);
            return jsonRes({ ok: true, data: parsed });
          } catch (e) {
            return jsonRes({ ok: true, data: null });
          }
        }
        return jsonRes({ ok: true, data: null });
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
          let prevObj = memoryUserSyncCache.get(uid);
          if (!prevObj && kv && !checkKvBlocked()) {
            try {
              const rawPrev = await globalSafeKvGet(kv, `user_sync:${uid}`);
              if (rawPrev) {
                prevObj = JSON.parse(rawPrev);
                memoryUserSyncCache.set(uid, prevObj);
              }
            } catch {}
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
          memoryUserSyncCache.set(uid, payload);

          if (kv && !checkKvBlocked()) {
            await globalSafeKvPut(kv, `user_sync:${uid}`, JSON.stringify(payload), { expirationTtl: 15552000 });
          }

          return jsonRes({ ok: true, updatedAt: payload.updatedAt });
        } catch (e) {
          return jsonRes({ ok: true, updatedAt: Date.now() });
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

      return jsonRes({ ok: true, donors: list || [] });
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

      const stars = Number(body?.stars) || 5;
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
      const kv = env.PREFS_KV;
      const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        }
      });
      const fbApiKey = getFirestoreApiKey(env);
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

          if (!fbApiKey) return false;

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
            `?key=${fbApiKey}&${maskParams}`;

          const res = await fetch(firestoreUrl, {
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
        const fbApiKey = getFirestoreApiKey(env);
        if (fbApiKey) {
          try {
            const docs = await fetchAllFirestoreUsers(fbApiKey);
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

    if (request.method !== "POST") return new Response("OK");

    // Optional Telegram Webhook Secret Token verification (prevents forged webhook updates)
    if (env?.WEBHOOK_SECRET) {
      const tgSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (!timingSafeEqualStr(tgSecret, String(env.WEBHOOK_SECRET))) {
        return new Response("Forbidden", { status: 403 });
      }
    }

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
      if (!p && env.FIREBASE_API_KEY && uid) {
        try {
          const url = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uid}?key=${env.FIREBASE_API_KEY}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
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
      if (data?.group && env.FIREBASE_API_KEY) {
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
        const firestoreUrl = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${sUid}?key=${env.FIREBASE_API_KEY}&${maskStr}`;
        fetch(firestoreUrl, {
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
        if (!force && currentPlan(mem?.data) && (Date.now() - (mem.ts || 0) < 15 * 60 * 1000)) {
          gradesData = mem.data;
        }

        if (!gradesData && KV && !checkKvBlocked()) {
          try {
            rawCache = await KV.get(cacheKey);
            if (rawCache) {
              const c = JSON.parse(rawCache);
              if (!force && currentPlan(c?.data) && (Date.now() - (c.ts || 0) < 15 * 60 * 1000)) {
                gradesData = c.data;
                memoryDekanatCache.set(String(userId), c);
              }
            }
          } catch {}
        }

        if (!gradesData) {
          try {
            const previous = rawCache ? JSON.parse(rawCache) : mem;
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

      if (!gradesData && env.FIREBASE_API_KEY && userId) {
        try {
          const url = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${userId}?key=${env.FIREBASE_API_KEY}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
          if (res.ok) {
            const doc = await res.json();
            const df = doc.fields?.dekanat?.mapValue?.fields;
            if (df) {
              const dataMap = df.data?.mapValue?.fields;
              if (dataMap) {
                gradesData = {
                  studentName: dataMap.studentName?.stringValue || df.userName?.stringValue || "Студент",
                  group: dataMap.group?.stringValue || prefs?.group || "",
                  average: dataMap.average?.stringValue || "0",
                  subjects: []
                };
                const rawSubs = dataMap.subjects?.arrayValue?.values || [];
                for (const sv of rawSubs) {
                  const sf = sv.mapValue?.fields;
                  if (!sf) continue;
                  const subj = {
                    subject: sf.subject?.stringValue || "",
                    total: Number(sf.total?.integerValue || sf.total?.stringValue || 0),
                    ects: sf.ects?.stringValue || "",
                    teacher: sf.teacher?.stringValue || "",
                    grades: []
                  };
                  const rawGrades = sf.grades?.arrayValue?.values || [];
                  for (const gv of rawGrades) {
                    const gf = gv.mapValue?.fields;
                    if (gf) {
                      subj.grades.push({
                        category: gf.category?.stringValue || "",
                        value: Number(gf.value?.integerValue || gf.value?.stringValue || 0)
                      });
                    }
                  }
                  gradesData.subjects.push(subj);
                }
              }
            }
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

    
    
    

    

    const getStableAvatarUrl = (userId) => {
      if (!WORKER_URL) return "";
      return `${WORKER_URL}/avatar/${userId}`;
    };

    const saveUserToFirebase = async (from, explicitGroup = null) => {
      if (!from?.id) return;
      const uidStr = String(from.id);
      const fbApiKey = getFirestoreApiKey(env);

      // Throttling: only send HTTP PATCH to Firebase at most once every 15 mins per user, unless group explicitly changed
      const lastSaved = memoryUserLastSaved.get(uidStr) || 0;
      if (!explicitGroup && (Date.now() - lastSaved < 15 * 60 * 1000)) {
        return;
      }
      memoryUserLastSaved.set(uidStr, Date.now());

      try {
        const photo_url = getStableAvatarUrl(uidStr);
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

        if (fbApiKey) {
          const maskParams = updateMaskFields.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
          const firestoreUrl =
            `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uidStr}` +
            `?key=${fbApiKey}&${maskParams}`;

          const res = await fetch(firestoreUrl, {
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

      const fbApiKey = getFirestoreApiKey(env);
      if (fbApiKey) {
        try {
          const docs = await fetchAllFirestoreUsers(fbApiKey);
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
        const fbApiKey = getFirestoreApiKey(env);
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

              if (!fbApiKey) return false;

              const fields = { id: { stringValue: uid } };
              const updateMask = ["id"];
              if (grp) { fields.group = { stringValue: grp }; updateMask.push("group"); }
              if (firstName) { fields.first_name = { stringValue: firstName }; updateMask.push("first_name"); }
              if (lastName) { fields.last_name = { stringValue: lastName }; updateMask.push("last_name"); }
              if (username) { fields.username = { stringValue: username }; updateMask.push("username"); }
              if (fullName) { fields.name = { stringValue: fullName }; fields.full_name = { stringValue: fullName }; updateMask.push("name", "full_name"); }
              if (displayName) { fields.display_name = { stringValue: displayName }; updateMask.push("display_name"); }

              const maskParams = updateMask.map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join("&");
              const firestoreUrl = `https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${uid}?key=${fbApiKey}&${maskParams}`;
              const res = await fetch(firestoreUrl, {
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

        const fbApiKey = getFirestoreApiKey(env);
        if (fbApiKey) {
          try {
            await fetch(`https://firestore.googleapis.com/v1/projects/telegram-xmice/databases/(default)/documents/users/${targetUid}?key=${fbApiKey}`, {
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
      const isXmice = (fromUser?.username ?? "").toLowerCase().replace("@", "") === "xmice" || userId === ADMIN_USER_ID;
      const isGroup = isSupportGroup(chatId);

      if (!isGroup && !isXmice) {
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
    const isXmice = (fromUser?.username ?? "").toLowerCase().replace("@", "") === "xmice" || userId === ADMIN_USER_ID;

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
        photo_url:    WORKER_URL ? `${WORKER_URL}/avatar/${msg.from.id}` : "",
      };

      await storeAuthCode(linkCode, userData, 600, env);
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
    if (candidateCode) {
      const item = await getAuthCode(candidateCode, env);
      if (!item) {
        await sendPlain(
          chatId,
          "⚠️ Код не знайдено або термін його дії закінчився (10 хв).\nБудь ласка, натисніть «🔄 Новий код» на сайті та надішліть новий код сюди."
        );
        return new Response("OK");
      }
      if (item.status === "confirmed") {
        await sendPlain(
          chatId,
          "✅ Цей код уже успішно підтверджено!\nПоверніться у браузер — ви вже увійшли на сайті."
        );
        return new Response("OK");
      }
      if (item.status === "__pending__") {
        await confirmAccountLinking(candidateCode);
        return new Response("OK");
      }
    }

    // 3. Browser direct link: /start link_...
    if (text.startsWith("/start link_")) {
      const linkToken = text.replace("/start link_", "").trim();
      if (linkToken) {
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
          photo_url:    WORKER_URL ? `${WORKER_URL}/avatar/${msg.from.id}` : "",
        };

        await storeLinkToken(linkToken, userData, 600, env);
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
  },

  // ─── CRON: auto-check Dekanat grades for all users ─────────────────────────
  async scheduled(event, env, ctx) {
    const now = Date.now();
    memoryCronLastRun = { ts: now, cron: event?.cron || '' };
    const minute = Math.floor((event.scheduledTime || now) / 60000);
    if (env?.PREFS_KV && !checkKvBlocked() && minute % 180 === 0) {
      await globalSafeKvPut(env.PREFS_KV, 'cron_last_run', JSON.stringify(memoryCronLastRun));
    }
    return dispatchGradeChecks(env, event.scheduledTime || now);
  },

  async queue(batch, env, ctx) {
    // max_batch_size=1 gives each pair its own external request budget.
    for (const message of batch.messages) {
      const keys = message.body.keys;
      const result = await runDekanatAutoCheck(env, ctx, {
        keys, skipMs: 0, reverse: message.attempts > 1
      });
      const failed = !result.ok || result.users?.some(u =>
        u.partialFetch || u.pendingCount || u.skipped === 'subrequest_budget' ||
        (u.error && u.error !== 'AUTH_INVALID_CREDENTIALS'));
      if (failed) {
        console.warn('[grades] retry requested', {
          attempt: message.attempts, checked: result.checkedCount, requests: result.subrequestsUsed
        });
        message.retry({ delaySeconds: 120 });
      } else {
        message.ack();
      }
    }
  },
};

// Stable minute buckets. Two complete night rounds start at 01:00 and 04:30 Kyiv.
function gradeSlot({hour, minute}) {
  if (hour < 1 || hour >= 8) return minute % 20;
  const offset = ((hour - 1) * 60 + minute) % 210;
  return offset < 200 && offset % 10 === 0 ? offset / 10 : null;
}

async function dispatchGradeChecks(env, scheduledTime) {
  const slot = gradeSlot(getKyivDateParts(new Date(scheduledTime)));
  if (slot === null) return;
  if (checkKvBlocked()) throw new Error('KV blocked');
  const keys = await getDekanatCredsKeyList(env.PREFS_KV);
  const selected = keys.filter((_, index) => index % 20 === slot);
  const jobs = [];
  for (let i = 0; i < selected.length; i += 2) {
    jobs.push({
      body: { keys: selected.slice(i, i + 2) },
      delaySeconds: Math.floor(60 * i / (2 * Math.ceil(selected.length / 2)))
    });
  }
  if (jobs.length) await env.GRADE_CHECKS.sendBatch(jobs);
}

// Keep undelivered grades outside the public grades data, in the same KV record.
// A refresh can show a grade immediately without acknowledging Telegram delivery.
async function syncGradeNotifications(env, userId, cached, freshData, counter, clientKeys = []) {
  const kv = env.PREFS_KV;
  const known = await getUserKnownGradeKeys(kv, userId);
  // A manual and scheduled fetch can finish in either order in the same isolate.
  const latest = memoryDekanatCache.get(String(userId));
  if (cached && latest?.ts > cached.ts && currentPlan(latest.data)) cached = latest;
  const previous = cached?.data?.subjects;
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
    const result = await notifyTelegramNewGrade(env, userId, grade);
    counter.count += result.subrequestsUsed || 0;
    if (result.delivered || result.disabled || result.permanentFailure || result.alreadySent) {
      known.add(key);
      waiting.delete(key);
      changed = true;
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
  if (kv && (getGradesFingerprint(cached?.data) !== getGradesFingerprint(persisted.data) ||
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
        const memLastChecked = memoryDekanatLastChecked.get(sUid) || 0;
        if (!options.force && memLastChecked && (nowTs - memLastChecked) < SKIP_IF_NEWER_MS) {
          userResults.push({ userId, skipped: 'recently_checked_ram', ts: memLastChecked });
          continue;
        }

        const rawCreds = await kv.get(keyName);
        const dec = await decryptDekanatCreds(rawCreds, env);
        if (!dec?.creds) continue;
        const { user_name, user_pwd } = dec.creds;
        if (!user_name || !user_pwd) continue;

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

        let freshData;
        try {
          freshData = await fetchDekanatGrades(user_name, user_pwd, {
            cachedData: currentPlan(cached?.data) ? cached.data : null,
            subreqCounter
          });
        } catch (fetchErr) {
          userResults.push({ userId, user_name, error: fetchErr.message });
          continue;
        }

        checkedCount++;
        const sync = await syncGradeNotifications(env, userId, cached, freshData, subreqCounter);
        newGradesTotal += sync.added;
        userResults.push({
          userId,
          user_name,
          hasNewGrades: sync.added > 0,
          deliveredAny: sync.deliveredAny,
          pendingCount: sync.pendingCount,
          partialFetch: Boolean(freshData.partialFetch),
          totalAbsences: freshData.totalAbsences || 0,
          subjectsCount: (freshData.subjects || []).length
        });

      } catch (userErr) {
        console.error(`[cron:dekanat] userId=${userId} error:`, userErr.message);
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
