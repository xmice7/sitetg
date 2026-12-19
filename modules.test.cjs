const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');

test('UI scripts share page bindings and are included in the offline shell', () => {
  const html = read('index.html');
  const scripts = [...html.matchAll(/<script src="(\.\/ui\/[^"]+\.js)"><\/script>/g)];
  const files = fs.readdirSync(path.join(__dirname, 'ui')).filter(f => f.endsWith('.js'));
  assert.deepEqual(scripts.map(m => m[1]).sort(), files.map(f => './ui/' + f).sort());
  const precache = vm.runInNewContext(read('sw.js') + '\nPRECACHE_URLS', {
    self: { addEventListener() {} }, URL
  });
  const page = vm.createContext({});
  page.window = page;
  for (const [tag, file] of scripts) {
    assert.ok(html.indexOf(tag) < html.indexOf('function init()'));
    assert.ok(precache.includes(file), file);
    vm.runInContext(read(file), page, { filename: file });
  }
  assert.equal(page.timeToSeconds('08:30'), 30600);
  for (const fn of ['render', 'initAnnouncement', 'initWelcomeModal', 'initCustomLessonsUI',
    'computeAbsencesAnalytics', 'initWinterSnow', 'initTeacherScheduleLookup']) {
    assert.equal(typeof page[fn], 'function', fn);
  }
});

test('Worker routes schedule and Telegram requests through real module imports', async () => {
  const worker = (await import('./worker.js')).default;
  const env = { WEBHOOK_SECRET: 'fixture' };
  const post = (route, secret = '') => worker.fetch(new Request('https://example.invalid' + route, {
    method: 'POST', body: 'invalid json',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }
  }), env, {});
  assert.equal((await post('/schedule')).status, 405);
  assert.equal((await post('/')).status, 403);
  const response = await post('/', env.WEBHOOK_SECRET);
  assert.equal(response.status, 400);
  assert.equal(await response.text(), 'Bad JSON');
});
