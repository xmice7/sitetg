export function decodeEntities(str) {
  return str
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

export function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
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

export function extractStudentDossier(html, detectedGroup = "", fallbackUserName = "") {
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

export function extractStudentName(html, fallbackUserName = "") {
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

export function parseSubjectMarksHtml(html, optText, escSurname) {
  let teacher = "";
  let grades = [];
  let total = 0;
  let summaryAbsences = 0;

  // Check format 1: new Dekanat v5.4 student-view (#mMarksStudent)
  if (/id=["']mMarksStudent["']/i.test(html)) {
    const finalMatch = html.match(/Підсумковий бал[^<]*:\s*<strong[^>]*>\s*([\d.,]+)/i);
    const totalMatch = finalMatch || html.match(/Сума балів[^<]*:\s*<strong[^>]*>\s*([\d.,]+)/i);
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
    return { matched: true, teacher, grades, total, summaryAbsences, finalReported: Boolean(finalMatch && total > 0) };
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

export function planKey(name) {
  return String(name || '').normalize('NFC').toLowerCase()
    .replace(/[\s'’ʼ‘\x60‐‑–—.-]+/gu, '');
}

export function isCoursework(subject) {
  return /^курсова\s+робота(?:$|[\s(:-])/iu.test(subject);
}

// Parse the two sections independently. Electives are listed AFTER both semesters.
export function parseStudyPlan(html, term, diagnostic = {}) {
  const fail = reason => { diagnostic.planError = reason; return null; };
  if (!html || /Access violation|Internal Application Error/i.test(html)) return fail(html ? 'PLAN_SERVER' : 'PLAN_EMPTY');
  const year = stripTags(html).match(/(\d{4})\s*[/–-]\s*(\d{4})\s*навчальн/i);
  if (year && (+year[1] !== term.year || +year[2] !== term.year + 1)) return fail('PLAN_YEAR');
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
      if (!elective) return fail('PLAN_ELECTIVE');
      add({ ...elective, credits: elective.credits || row.credits });
    } else add(row);
  }
  if (!completed) return fail('PLAN_SECTION');
  if (!rows.length || !subjects.length) return fail('PLAN_ROWS');
  for (const elective of electives.slice(index)) add(elective);
  // The journal uses a separate generic entry. The parent already carries its ECTS.
  if (rows.some(row => row.coursework) && !subjects.some(s => isCoursework(s.subject))) {
    add({ subject: 'Курсова робота' });
  }
  return { ...term, version: 3, checkedAt: Date.now(), subjects };
}

export function parseCourseworkScore(html) {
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

export function matchPlanOptions(options, plan) {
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
