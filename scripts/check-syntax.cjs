// Синтаксическая проверка исходников для npm run check.
//
// Прежний скрипт перечислял файлы вручную, поэтому домены (discord-*,
// audio-capture, settings, app-window, constants, errors) и сами тесты
// оставались без проверки: опечатка всплывала только при require или при
// нарезке тестом. Обход файловой системы покрывает новый файл сразу.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function collect(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collect(full));
    } else if (/\.(js|cjs)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

const targets = [
  ...collect(path.join(root, 'src')),
  ...collect(path.join(root, 'scripts'))
].sort();

let failed = 0;
for (const file of targets) {
  const relative = path.relative(root, file);
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status === 0) {
    console.log(`ok   ${relative}`);
    continue;
  }
  failed++;
  console.log(`FAIL ${relative}`);
  const details = (result.stderr || result.stdout || '').trim();
  if (details) console.log(details.split('\n').map(line => `     ${line}`).join('\n'));
}

console.log(`\n${targets.length - failed}/${targets.length} files parse.`);
process.exitCode = failed ? 1 : 0;