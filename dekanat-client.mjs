import { getKyivDateParts } from './schedule.mjs';
import { isCoursework, extractStudentName, extractStudentDossier, parseStudyPlan, planKey, stripTags, matchPlanOptions, parseSubjectMarksHtml, parseCourseworkScore } from './grades-parser.mjs';
import { win1251Decoder, encodeForm } from './dekanat-encoding.mjs';

/* =========================================================================
   DEKANAT LNU JOURNAL & GRADES ENGINE
   ========================================================================= */

const DEKANAT_CLASSMAN_URL = 'https://dekanat.lnu.edu.ua/cgi-bin/classman.cgi';

// The university also serves its maintenance notice as a successful HTTP 200.
function decodeDekanatPage(buffer) {
  const html = win1251Decoder.decode(buffer);
  if (/технічне\s+обслуговування|тривають\s+технічні\s+роботи/i.test(html)) {
    throw Error('DEKANAT_MAINTENANCE');
  }
  return html;
}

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

function studyTerm({ year, month, day } = getKyivDateParts()) {
  const first = month >= 9 || month === 1 || (month === 2 && day < 8);
  return { year: month >= 9 ? year : year - 1, semester: first ? 1 : 2 };
}

function currentPlan(data, term = studyTerm()) {
  const plan = data?.studyPlan;
  return plan?.year === term.year && plan.semester === term.semester &&
    plan.checkedAt > 0 && Array.isArray(plan.subjects) && plan.subjects.length &&
    (plan.version === 3 || !plan.subjects.some(s => isCoursework(s.subject))) &&
    data.subjects?.length === plan.subjects.length &&
    plan.subjects.every((row, i) => row.subject === data.subjects[i]?.subject) ? plan : null;
}

const GRADE_REQUEST_LIMIT = 46; // Four spare external requests on Workers Free.

async function fetchDekanatGrades(user_name, user_pwd, options = {}) {
  const diagnostic = options.diagnostic || {};
  diagnostic.stage='INIT';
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
  if (!initRes.ok) throw new Error('INIT_HTTP_'+initRes.status);

  let cookieJar = parseCookiesFromHeaders(initRes.headers);

  const initBuf = await initRes.arrayBuffer();
  const initHtml = decodeDekanatPage(initBuf);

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
  diagnostic.stage='LOGIN';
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
    diagnostic.stage='REDIRECT';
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

  if (!postRes.ok) throw new Error(diagnostic.stage+'_HTTP_'+postRes.status);
  const postBuf = await postRes.arrayBuffer();
  postHtml = decodeDekanatPage(postBuf);

  if (/Ви невірно вказали Прізвище або № залікової книжки/i.test(postHtml)) {
    throw new Error("AUTH_INVALID_CREDENTIALS");
  }

  if (/Access violation/i.test(postHtml) || /Internal Application Error/i.test(postHtml)) {
    throw new Error(diagnostic.stage+'_SERVER');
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

  diagnostic.stage='PLAN';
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
        studyPlan = parseStudyPlan(decodeDekanatPage(pBuf), term, diagnostic) || previousPlan;
      } else diagnostic.planError = 'PLAN_HTTP_'+pRes.status;
    } catch (err) {
      if (err.message==='DEKANAT_MAINTENANCE') throw err;
      diagnostic.planError = err.message==='SUBREQUEST_BUDGET' ? err.message
        : err.message==='INVALID_PLAN_URL' ? 'PLAN_URL'
        : ['TimeoutError','AbortError'].includes(err.name) ? 'PLAN_TIMEOUT' : 'PLAN_NETWORK';
      // Only the same student's verified plan for this term may be reused.
    }
  }
  if (!studyPlan) {
    if (!sesID && diagnostic.planError==='PLAN_SECTION') diagnostic.planError='PLAN_NO_SESSION';
    throw new Error('STUDY_PLAN_UNAVAILABLE');
  }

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
  diagnostic.stage='JOURNAL';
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
      n7Html = decodeDekanatPage(n7Buf);
    }
  } catch (e) {
    if (e.message==='DEKANAT_MAINTENANCE') throw e;
  }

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

    diagnostic.stage='SUBJECT';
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
          const html = decodeDekanatPage(buf);
          return { opt, html, failed: /Access violation|Internal Application Error/i.test(html) };
        } catch (e) {
          if (e.message==='DEKANAT_MAINTENANCE') throw e;
          return { opt, html: null, failed: true };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      for (const item of batchResults) {
        if (!item || item.failed || !item.html) {
          diagnostic.failedStage='subject';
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
    diagnostic.failedStage='journal';
    failedSubjectCount++;
  }

  // Some students get only the final mark, with no current journal entries.
  const course = subjectMap.get('Курсова робота');
  if (course && n7Html && (!course.total || course.grades.some(g => g.fromSemester))) {
    try {
      countFetch();
      diagnostic.stage='SUMMARY';
      const summary = await fetch(`${DEKANAT_CLASSMAN_URL}?n=6&typeView=4&action=20&idtype=0&sesID=${encodeURIComponent(sesID)}`, {
        redirect: "manual",
        headers: { Referer: n7Url, Cookie: jarToCookieHeader(cookieJar) },
        signal: AbortSignal.timeout(6000)
      });
      if (!summary.ok) throw new Error('SEMESTER_SUMMARY_UNAVAILABLE');
      const score = parseCourseworkScore(decodeDekanatPage(await summary.arrayBuffer()));
      if (score !== null) {
        applyParsedSubject({ subject: course.subject }, {
          matched: true, total: score, summaryAbsences: 0,
          grades: [...course.grades.filter(g => g.isAbsence), { fromSemester: true, category: 'КР', categoryLabel: 'Курсова робота',
            date: '', value: score, isAbsence: false }]
        });
      }
    } catch (e) {
      if (e.message==='DEKANAT_MAINTENANCE') throw e;
      diagnostic.failedStage='summary';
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

export { decodeDekanatPage, currentPlan, fetchDekanatGrades, GRADE_REQUEST_LIMIT };
