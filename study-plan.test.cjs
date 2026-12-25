const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = require('./worker-fixture.cjs');
const row = (...values) => '<tr>' + values.map(v => '<td>' + v + '</td>').join('') + '</tr>';
const first = ['Алгоритми і структури даних', 'Бази даних', 'Вища математика', 'Всесвіт кіно',
  'Іноземна мова', 'Основи національного спротиву', 'Патерни проектування', 'Функціональне програмування'];
const placeholder = 'Дисципліни вільного вибору';
const planHtml = 'на 2026/2027 навчальний рік<table>' + row('1 півріччя') +
  first.map((s, i) => row(i+1, i === 3 ? placeholder : s, '4,5', 16, '', '', '', '', '', '', '', '—')).join('') +
  row('Разом:') + row('2 півріччя') + row(1, placeholder, 3) + row('Разом за рік') +
  '</table><table>' + row('№', 'ВИБІРКОВИЙ КОМПОНЕНТ', 'Півріччя') +
  row(1, 'Відеоконтент соцмереж', 2, 3) + row(2, 'Всесвіт кіно', 1, 3) + '</table>';

function setup() {
  const calls = [];
  const options = ['Бази даних (ч.2)', 'Відеоконтент соцмереж', ...first, 'Курсова робота'];
  const ctx = {...require('./grades-parser.mjs'),system:require('./system.mjs'),login:require('./login.mjs'),
    console, URL, URLSearchParams, TextEncoder, TextDecoder, AbortSignal, crypto,
    planHtml, calls, date: {year: 2026, month: 12, day: 19},
    async fetch(url, init) {
      const u = new URL(url);
      let html = '';
      if (u.pathname.endsWith('html_doc.cgi')) {
        calls.push('plan');
        html = ctx.planHtml;
      } else if (u.searchParams.get('n') === '6') {
        calls.push('summary');
        html = ctx.summary || '';
      } else if (u.searchParams.get('n') === '7') {
        html = '<select name="prt">' + options.map((name,i) =>
          '<option value="' + (i+1) + '"' + (!i ? ' selected' : '') + '>' + name + '</option>'
        ).join('') + '</select><table id="mMarks"></table>';
      } else if (init.method === 'POST' && !u.searchParams.has('n')) {
        const id = new URLSearchParams(init.body).get('prt');
        calls.push(options[Number(id)-1]);
        if (ctx.journal && options[Number(id)-1] === first[0]) html = ctx.journal;
        else html = ctx.emptyCourse && options[Number(id)-1] === 'Курсова робота' ? 'empty' : '<table id="mMarksStudent">' + row('10.12.2026', 'Лаб', '5') + '</table>';
      }
      return new Response(html);
    }
  };
  // Fixtures are UTF-8. All requests are intercepted, including login.
  vm.runInNewContext(source.replace('export default {', 'const worker = {')
    .replace("new TextDecoder('windows-1251')", "new TextDecoder('utf-8')") +
    '\ngetKyivDateParts = () => date;',ctx);
  ctx.sync = (cachedData, refreshPlan = false) =>
    ctx.fetchDekanatGrades('test', 'test', {cachedData, refreshPlan});
  return ctx;
}

test('only the eight planned subjects are requested, even with a selected unrelated journal option', async () => {
  const api = setup();
  const data = await api.sync({subjects: [{subject:'Курсова робота'}]});
  assert.deepEqual(api.calls, ['plan', ...first]);
  assert.deepEqual(Array.from(data.subjects, s => s.subject), first);
  assert.equal(data.subjects[0].credits, 4.5);
  assert.equal(data.subjects[3].grades[0].value, 5);
  assert.equal(data.subjects[3].total, 5);
  assert.equal(data.subjects[3].credits, 3);
  api.calls.length = 0;
  await api.sync(data);
  assert.deepEqual(api.calls, first);
});

test('semester rollover reloads the plan and uses the elective semester, not row order', async () => {
  const api = setup();
  const old = await api.sync();
  api.calls.length = 0;
  api.date = {year: 2027, month: 2, day: 8};
  const fresh = await api.sync(old);
  assert.deepEqual(api.calls, ['plan','Відеоконтент соцмереж']);
  assert.equal(fresh.subjects.length, 1);
  api.date.month = 9;
  await assert.rejects(api.sync(fresh), /STUDY_PLAN_UNAVAILABLE/);
});

test('failed refresh uses only an already verified plan from this semester', async () => {
  const api = setup();
  const old = await api.sync();
  old.studyPlan.checkedAt -= 86400001;
  api.planHtml = 'Access violation';
  api.calls.length = 0;
  await api.sync(old);
  assert.deepEqual(api.calls, ['plan', ...first]);
  api.calls.length = 0;
  await assert.rejects(api.sync({subjects:old.subjects}), /STUDY_PLAN_UNAVAILABLE/);
  assert.deepEqual(api.calls, ['plan']);
});

test('different elective choices are isolated and missing journal entries remain visible', async () => {
  const api = setup();
  const one = await api.sync();
  api.planHtml = planHtml.replace('Всесвіт кіно', 'Інший вибір');
  api.calls.length = 0;
  const two = await api.sync();
  assert.equal(one.subjects[3].subject, 'Всесвіт кіно');
  assert.equal(two.subjects[3].subject, 'Інший вибір');
  assert.ok(!api.calls.includes('Всесвіт кіно'));
  assert.equal(two.subjects[3].grades.length, 0);
});

test('a truncated table cannot replace a verified plan', async () => {
  const api = setup();
  const old = await api.sync();
  api.planHtml = planHtml.split('Разом:')[0];
  const fresh = await api.sync(old, true);
  assert.equal(fresh.studyPlan, old.studyPlan);
  await assert.rejects(api.sync(), /STUDY_PLAN_UNAVAILABLE/);
});

test('browser ignores old lists and expires the semester at midnight in Kyiv', async () => {
  const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
  const data = await setup().sync();
  let stored = {subjects:data.subjects};
  let instant = '2027-02-07T21:59:00Z';
  const read = vm.runInNewContext(html.slice(html.indexOf('function readPlanGrades()'),
    html.indexOf('function updateCardPreview()')) + 'readPlanGrades', {
    localStorage: {getItem: () => JSON.stringify(stored)},
    Date: class extends Date { constructor() { super(instant); } }
  });
  assert.equal(read(), null);
  stored = data;
  assert.equal(read().subjects.length, 8);
  instant = '2027-02-07T22:00:00Z';
  assert.equal(read(), null);
});

function withCoursework(marker) {
  return planHtml.replace(row(2, 'Бази даних', '4,5', 16, '', '', '', '', '', '', '', '—'),
    row(2, 'Бази даних', '4,5', 16, '', '', '', '', marker, '', '', '—'));
}

test('coursework is a separate journal grade only in the marked term with no extra credits', async () => {
  const api = setup();
  api.planHtml = withCoursework('КР');
  const result = await api.sync();
  assert.deepEqual(api.calls, ['plan', ...first, 'Курсова робота']);
  const course = result.subjects.at(-1);
  assert.equal(course.subject, 'Курсова робота');
  assert.equal(course.total, 5);
  assert.equal(course.credits, null);
  api.date = {year:2027, month:3, day:1};
  assert.ok(!(await api.sync(result)).subjects.some(s => s.subject === course.subject));
  api.date = {year:2026, month:12, day:19};
  api.planHtml = withCoursework('Кр');
  assert.equal((await api.sync()).subjects.length, 8);
});

test('coursework can use an unambiguous semester mark and never uses hours or duplicate rows', async () => {
  const api = setup();
  api.planHtml = withCoursework('КР');
  api.emptyCourse = true;
  api.summary = row('Курсова робота', 30, 'Семестрові бали');
  const old = await api.sync();
  assert.equal(old.subjects.at(-1).total, 0);
  api.summary = row('Курсова робота', 30, '92 / A / 5');
  const result = await api.sync(old);
  assert.equal(result.subjects.at(-1).total, 92);
  assert.equal(api.findNewGrades(old.subjects, result.subjects)[0].value,92);
  api.summary = row('Курсова робота', 30, '94 / A / 5');
  const updated = await api.sync(result);
  assert.equal(updated.subjects.at(-1).total, 94);
  assert.equal(updated.subjects.at(-1).grades.length,1);
  assert.equal(api.parseCourseworkScore(api.summary + api.summary), null);
});

function renderCard(subject) {
  const html = fs.readFileSync(__dirname + '/index.html','utf8');
  const render = vm.runInNewContext(html.slice(html.indexOf('function renderSubjectCard('),
    html.indexOf('function initGradesLegend(')) + 'renderSubjectCard',
    {escapeHtml: String, DEKANAT_CATEGORIES_MAP: {}});
  return render(subject);
}

test('coursework never inherits a lecturer from a parent, journal header or stale card', async () => {
  const api = setup();
  api.planHtml = withCoursework('КР').replace('КР</td><td></td><td></td><td>—',
    'КР</td><td></td><td></td><td>Lecturer');
  const parse = api.parseSubjectMarksHtml;
  api.parseSubjectMarksHtml = (...args) => ({...parse(...args), teacher: 'Header'});
  const data = await api.sync();
  const course = data.subjects.at(-1);
  assert.equal(data.studyPlan.subjects[1].teacher, 'Lecturer');
  assert.equal(course.teacher, '');
  assert.equal(course.total, 5);
  assert.doesNotMatch(renderCard(course), /subject-grade-teacher|👨‍🏫/);
  assert.match(renderCard(data.subjects[1]), /Header/);
  delete course.supervisor;
  course.teacher = 'Lecturer';
  data.studyPlan.version = 2;
  assert.doesNotMatch(renderCard(course), /Lecturer|👨‍🏫/);
  assert.equal(api.currentPlan(data), null);
  assert.equal((await api.sync(data)).subjects.at(-1).teacher, '');
});

test('only a supervisor named on the coursework row is shown', async () => {
  const api = setup();
  for (const name of ['Supervisor', '', '—']) {
    api.planHtml = planHtml.replace(row('Разом:'),
      row(9, 'Курсова робота', '', '', '', '', '', '', '', '', '', name) + row('Разом:'));
    const course = (await api.sync()).subjects.at(-1);
    if (name === 'Supervisor') assert.match(renderCard(course), /👨‍🏫 Supervisor/);
    else assert.doesNotMatch(renderCard(course), /subject-grade-teacher|👨‍🏫/);
  }
});

test('journal adds the exam to the semester subtotal, recalculates GPA and never doubles a final',async()=>{
  const api=setup();
  const table='<table id="mMarksStudent">'+row('10.12.2026','Лаб','37')+row('18.12.2026','Екз','35','35')+'</table>';
  api.journal='Сума балів: <strong>37</strong>'+table;
  const firstResult=await api.sync();
  const s=firstResult.subjects[0];
  assert.deepEqual([s.semesterPoints,s.examPoints,s.total,s.ects],[37,35,72,'C']);
  assert.equal(firstResult.average,'13.4');
  assert.equal(firstResult.weightedAverage,((72*4.5+5*30)/34.5).toFixed(2));
  for(const heading of ['Сума балів: <strong>72</strong>','','Сума балів: <strong>37</strong> Підсумковий бал: <strong>72</strong>']){
    api.journal=heading+table;
    const fresh=await api.sync(firstResult);
    assert.equal(fresh.subjects[0].total,72);
  }
});
