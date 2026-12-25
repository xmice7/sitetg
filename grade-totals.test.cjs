const {test}=require('node:test');
const assert=require('node:assert/strict');
const {journalTotals,subjectScore}=require('./grade-totals.mjs');
const {findNewGrades}=require('./grade-history.mjs');
const grade=(category,value,date='')=>({category,value,date});

test('distinct exam components, decimal marks, absences and normal repeated labs',()=>{
  const s=subjectScore({total:42.5,grades:[grade('Лаб',20),grade('Лаб',20),grade('МК',2.5),
    grade('Екз','12,5'),grade('Іспит',35),grade('Екз','Н'),{...grade('Екз',12),isAbsence:true}]});
  assert.deepEqual([s.semesterPoints,s.examPoints,s.total,s.ects],[42.5,47.5,90,'A']);
  assert.equal(subjectScore(s).total,90);
});
test('existing snapshots recalculate without generating grade notifications or mutating the source',()=>{
  const old={subjects:[{subject:'A',credits:3,total:40,grades:[grade('Лек',40),grade('Екз',41)]},
    {subject:'Б',credits:2,total:61,grades:[grade('ЗалДз',61)]}]};
  const fresh=journalTotals(old);
  assert.deepEqual(fresh.subjects.map(s=>s.total),[81,61]);
  assert.equal(old.subjects[0].total,40);
  assert.equal(fresh.average,'71.0');
  assert.equal(fresh.weightedAverage,'73.00');
  assert.equal(journalTotals(fresh),fresh);
  assert.deepEqual(findNewGrades(old.subjects,fresh.subjects),[]);
});
test('explicit or already combined totals, standalone exams, and ungraded subjects',()=>{
  const grades=[grade('Лек',36),grade('Екзамен',25)];
  assert.equal(subjectScore({total:61,grades}).total,61);
  assert.equal(subjectScore({total:62,grades,finalReported:true}).total,62);
  assert.equal(subjectScore({total:25,grades:grades.slice(1)}).total,25);
  assert.equal(subjectScore({total:0,grades:[grade('Екз','Н')]}).total,0);
});

test('ambiguous exam retakes do not overflow the scale, old doubled cache is corrected',()=>{
  const grades=[grade('Лек',37),grade('Екз',35,'01.12'),grade('Екз',35,'01.12')];
  assert.equal(subjectScore({total:107,grades}).total,72);
  assert.equal(subjectScore({total:37,grades:[...grades,grade('Екз',40,'02.12')]}).total,37);
});
