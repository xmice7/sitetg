// Run the worker and its helpers in one isolated VM so fetch, dates and KV
// can be stubbed per fixture. Integration tests import the real ES modules.
const fs = require('node:fs');
const path = require('node:path');
const modules = [
  'http', 'kv', 'worker-cache', 'dekanat-encoding', 'schedule',
  'grade-totals', 'dekanat-client', 'grade-history', 'web-push', 'auth', 'firestore-users', 'telegram-bot'
];
module.exports = [...modules.map(name => name + '.mjs'), 'worker.js']
  .map(file => fs.readFileSync(path.join(__dirname, file), 'utf8')
    .replace(/^(?:import |export \{).*$/gm, ''))
  .join('\n');
