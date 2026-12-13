// Проверка контрактов доменов: перенос кода из main.js не должен оставлять
// использование внешних символов без require. Именно такие пропуски дважды
// ломали запуск приложения (randomBytes, ipcMain, randomUUID, PCM_FRAME_BYTES).
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const domainsDirectory = path.join(root, 'src', 'domains');

// Символы, которые домены могут использовать извне.
const external = {
  electron: ['app', 'BrowserWindow', 'ipcMain', 'dialog', 'webContents', 'safeStorage', 'protocol', 'session'],
  'node:path': ['path'],
  'node:fs': ['fs'],
  'node:crypto': ['randomBytes', 'randomUUID', 'createHash'],
  'node:https': ['https'],
  'node:child_process': ['spawn'],
  'sql.js/dist/sql-wasm-inline.js': ['initSqlJs'],
  ws: ['WebSocketServer'],
  'prism-media': ['prism'],
  'discord.js': ['Client', 'GatewayIntentBits', 'ChannelType', 'PermissionFlagsBits'],
  '@discordjs/voice': ['joinVoiceChannel', 'createAudioPlayer', 'createAudioResource', 'StreamType', 'VoiceConnectionStatus', 'entersState']
};

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
}

const files = fs.readdirSync(domainsDirectory).filter((name) => name.endsWith('.js'));
check('domains found', files.length > 0, files.join(', '));

for (const file of files) {
  const src = fs.readFileSync(path.join(domainsDirectory, file), 'utf8');
  const lines = src.split('\n');
  const missing = [];

  for (const [module, names] of Object.entries(external)) {
    for (const name of names) {
      const used = lines.some((line) => {
        if (line.trim().startsWith('//') || line.trim().startsWith('*')) return false;
        // Обращение к свойству (mainWindow.webContents.send) — не модуль.
        return new RegExp(`(?<![\\.\\w])${name}\\s*[\\.\\(]`).test(line) || new RegExp(`\\b${name}\\s*[,}]`).test(line);
      });
      if (!used) continue;
      // Символ считается импортированным, если он есть в любом destructuring
      // или объявлен отдельно (включая fallback-значения).
      const declared = new RegExp(`const\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=`).test(src)
        || new RegExp(`const\\s+${name}\\s*=`).test(src)
        || new RegExp(`let\\s+${name}\\s*=`, 'm').test(src);
      if (!declared) missing.push(`${name} (${module})`);
    }
  }
  check(`${file}: все внешние символы импортированы`, missing.length === 0, missing.join(', ') || 'ok');
}

// Каждый домен должен экспортировать функции, а не молча ничего не отдавать.
for (const file of files) {
  const src = fs.readFileSync(path.join(domainsDirectory, file), 'utf8');
  check(`${file}: экспортирует API`, /module\.exports\s*=/.test(src));
}

// Деструктурированные имена из локальных модулей должны существовать в них.
// Пропущенная константа даёт undefined в рантайме (setTimeout(..., undefined)
// срабатывает через 1 мс), а синтаксис и статический анализ этого не видят.
function exportedNames(filePath) {
  const fileSrc = fs.readFileSync(filePath, 'utf8');
  const names = new Set();
  const block = fileSrc.match(/module\.exports\s*=\s*\{([\s\S]*?)\n\}/);
  if (block) {
    for (const entry of block[1].split(',')) {
      // Формы: name, name: value, name(args) { ... } — берём ведущий
      // идентификатор, иначе method-shorthand выпадает из проверки.
      const key = entry.split(':')[0].trim().match(/^[A-Za-z_$][\w$]*/);
      if (key) names.add(key[0]);
    }
  }
  for (const match of fileSrc.matchAll(/module\.exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
    names.add(match[1]);
  }
  return names;
}

for (const file of files) {
  const src = fs.readFileSync(path.join(domainsDirectory, file), 'utf8');
  const missing = [];
  for (const match of src.matchAll(/const\s*\{([^}]*)\}\s*=\s*require\('(\.[^']*)'\)/g)) {
    // Алиас (exported: local) — проверяем имя из модуля, оно до двоеточия.
    const names = match[1].split(',').map(entry => entry.split(':')[0].trim()).filter(Boolean);
    const target = path.resolve(domainsDirectory, match[2]);
    if (!fs.existsSync(target)) {
      missing.push(`${match[2]} (файл не найден)`);
      continue;
    }
    const exported = exportedNames(target);
    for (const name of names) {
      if (!exported.has(name)) missing.push(`${name} (${match[2]})`);
    }
  }
  check(`${file}: имена из локальных модулей существуют`, missing.length === 0, missing.join(', ') || 'ok');
}

// Провода main.js пишутся вручную — тот же баг там опаснее всего: именно
// несуществующее имя из констант роняло загрузку списка серверов.
{
  const src = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
  const missing = [];
  for (const match of src.matchAll(/const\s*\{([^}]*)\}\s*=\s*require\('(\.[^']*)'\)/g)) {
    // Алиас (exported: local) — проверяем имя из модуля, оно до двоеточия.
    const names = match[1].split(',').map(entry => entry.split(':')[0].trim()).filter(Boolean);
    const target = path.resolve(root, 'src', match[2]);
    if (!fs.existsSync(target)) {
      missing.push(`${match[2]} (файл не найден)`);
      continue;
    }
    const exported = exportedNames(target);
    for (const name of names) {
      if (!exported.has(name)) missing.push(`${name} (${match[2]})`);
    }
  }
  check('main.js: имена из локальных модулей существуют', missing.length === 0, missing.join(', ') || 'ok');
}

// Обратная сторона: имя, экспортируемое соседним модулем, должно быть
// импортировано там, где используется. Домен голоса ронял discord:connect
// вызовом setDiscordClient(null) без require — синтаксис и статика молчали.
const exportedByModule = new Map();
for (const file of files) {
  exportedByModule.set(file, exportedNames(path.join(domainsDirectory, file)));
}
const foreignExports = new Map(); // имя -> файлы-владельцы
for (const [file, names] of exportedByModule) {
  for (const name of names) {
    if (!foreignExports.has(name)) foreignExports.set(name, []);
    foreignExports.get(name).push(file);
  }
}

function declaresLocally(src, name) {
  return new RegExp(`(?:const|let|var|function|class)\\s+${name}\\b`).test(src)
    || new RegExp(`const\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`).test(src)
    || new RegExp(`\\b${name}\\s*:[^=]`).test(src); // ключ-хук вида publishState: fn
}

for (const file of [...files, 'src/main.js']) {
  const isMain = file === 'src/main.js';
  const filePath = isMain ? path.join(root, 'src/main.js') : path.join(domainsDirectory, file);
  const src = fs.readFileSync(filePath, 'utf8');
  const lines = src.split('\n');
  const missing = [];
  for (const [name, owners] of foreignExports) {
    if (!isMain && owners.includes(file)) continue; // собственный экспорт
    // Только голый вызов name(: обращение к свойству модуля (domain.name())
    // — законная форма использования без импорта.
    const used = lines.some(line => new RegExp(`(?<![\\.\\w])${name}\\s*\\(`).test(line));
    if (used && !declaresLocally(src, name)) missing.push(`${name} (${owners.join(', ')})`);
  }
  check(`${isMain ? 'main.js' : file}: используемые имена соседних модулей импортированы`, missing.length === 0, missing.join(', ') || 'ok');
}

// Домен не должен пользоваться состоянием, которым не владеет сам.
// Собственные объявления домена исключаются: у настроек это settingsDb.
const foreignState = ['settingsDb', 'settingsMutationQueue', 'discordClient', 'voiceConnection',
  'audioPlayer', 'opusEncoder', 'discordState', 'captureManager'];
for (const file of files) {
  const src = fs.readFileSync(path.join(domainsDirectory, file), 'utf8');
  const lines = src.split('\n');
  const declares = (name) => new RegExp(`(?:const|let|var)\\s+${name}\\b`).test(src)
    || new RegExp(`\\b${name}\\s*=`).test(src);
  const leaked = [];
  for (const name of foreignState) {
    const used = lines.some((line) => new RegExp(`\\b${name}\\b`).test(line));
    if (used && !declares(name)) leaked.push(name);
  }
  check(`${file}: не использует чужое состояние`, leaked.length === 0, leaked.join(', ') || 'ok');
}

let failed = 0;
for (const result of results) {
  if (!result.ok) failed++;
  process.stdout.write(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.detail ? ` (${result.detail})` : ''}\n`);
}
if (failed) {
  process.stdout.write(`\n${failed} of ${results.length} checks failed\n`);
  process.exit(1);
}
process.stdout.write(`\n${results.length} domain contract checks passed\n`);