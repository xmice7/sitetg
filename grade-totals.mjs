// Shared by the Worker and offline diary. Leave the original grade events intact
// for notification history; only combine matching exam cells for scoring.
const points = value => Math.round(value * 100) / 100;

function gradeLetter(total) {
  return total >= 90 ? 'A' : total >= 81 ? 'B' : total >= 71 ? 'C' :
    total >= 61 ? 'D' : total >= 51 ? 'E' : total >= 35 ? 'FX' : total > 0 ? 'F' : '';
}

function subjectScore(subject) {
  if (subject.examPoints != null) return subject;
  const seen = new Set();
  let semester = 0, exam = 0;
  for (const g of subject.grades || []) {
    const value = Number(String(g.value).replace(',', '.'));
    if (g.isAbsence || !Number.isFinite(value) || value <= 0) continue;
    if (/^(?:екз\.?|екзамен|іспит)$/iu.test(String(g.category || '').trim())) {
      const key = JSON.stringify([g.date || '',value,g.note || '']);
      if (!seen.has(key)) exam += value;
      seen.add(key);
    } else semester += value;
  }
  const reported = Number(subject.total) || 0;
  semester = points(semester);
  exam = points(exam);
  if (!exam) return subject;
  // n=7 usually reports only classroom work. Explicit final scores and totals
  // that already include the exam must not receive that exam a second time.
  const sum = points(semester + exam);
  let total = reported || sum;
  // A legacy fallback could have summed the same exam cell twice.
  if (reported > 100 && sum <= 100) total = sum;
  if (!subject.finalReported && reported !== sum &&
      (reported === semester || (!semester && reported !== exam && reported <= 50))) {
    total = points(reported + exam);
  }
  if (total > 100) {
    // Ambiguous retakes cannot safely be combined beyond the grading scale.
    return {...subject,total:reported > 0 && reported <= 100 ? reported : semester,
      examPoints:exam,semesterPoints:null};
  }
  const split = total >= exam && (total === sum || total === points(reported + exam));
  return {...subject, total, ects: gradeLetter(total), examPoints: exam,
    semesterPoints: split ? points(total - exam) : null};
}

function journalTotals(data, fresh = false) {
  if (!Array.isArray(data?.subjects)) return data;
  const subjects = data.subjects.map(subjectScore);
  if (!fresh && subjects.every((s,i) => data.subjects[i] === s)) return data;
  const graded = subjects.filter(s => s.total > 0);
  const average = graded.length
    ? (graded.reduce((sum,s) => sum + Number(s.total),0) / graded.length).toFixed(1) : '0.0';
  let weighted = 0, credits = 0;
  for (const s of graded) {
    const cr = Number(s.credits);
    if (cr > 0) {
      weighted += s.total * cr;
      credits += cr;
    }
  }
  return {...data, subjects, average, weightedAverage: credits ? (weighted / credits).toFixed(2) : null};
}

if (typeof window !== 'undefined') window.journalTotals = journalTotals;
export { subjectScore, gradeLetter, journalTotals };
