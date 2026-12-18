const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(__dirname + '/worker.js', 'utf8');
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
  const ctx = {
    console, URL, URLSearchParams, TextEncoder, TextDecoder, AbortSignal, crypto,
    planHtml, calls, date: {year: 2026, month: 12, day: 19},
    async fetch(url, init) {
      const u = new URL(url);
      let html = '';
      if (u.pathname.endsWith('html_doc.cgi')) {
        calls.push('plan');
        html = ctx.planHtml;
      } else if (u.searchParams.get('n') === '7') {
        html = '<select name="prt">' + options.map((name,i) =>
          '<option value="' + (i+1) + '"' + (!i ? ' selected' : '') + '>' + name + '</option>'
        ).join('') + '</select><table id="mMarks"></table>';
      } else if (init.method === 'POST' && !u.searchParams.has('n')) {
        const id = new URLSearchParams(init.body).get('prt');
        calls.push(options[Number(id)-1]);
        html = '<table id="mMarksStudent">' + row('10.12.2026', 'Лаб', '5') + '</table>';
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
