// Проверка домена загрузки видео: разбор строк прогресса yt-dlp и
// формирование команды. Встроенного yt-dlp больше нет — сеть и бинарник
// не нужны, проверяем только чистые функции и понятную ошибку отсутствия.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');

// Домен требует electron: подменяем загрузчик, как это делают другие наборы.
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: false,
        getAppPath: () => root,
        getPath: name => (name === 'downloads' ? 'C:/Users/test/Downloads' : '')
      }
    };
  }
  return originalLoad.call(this, request, ...rest);
};

const domain = require(path.join(root, 'src', 'domains', 'media-download.js'));
Module._load = originalLoad;

const { parseProgressLine } = domain;

test('progress lines percent, size, speed and ETA', () => {
  const parsed = parseProgressLine('[download]  42.0% of ~125.36MiB at  8.10MiB/s ETA 00:15');
  assert.equal(parsed.percent, 42);
  assert.equal(parsed.size, '125.36MiB');
  assert.equal(parsed.speed, '8.10MiB/s');
  assert.equal(parsed.eta, '00:15');
});

test('progress without ETA still reports percent and keeps empty fields', () => {
  const parsed = parseProgressLine('[download] 100% of 12.00MiB in 00:05');
  assert.equal(parsed.percent, 100);
  assert.equal(parsed.size, '12.00MiB');
  // Отсутствующие поля — пустые строки: renderer различает их по truthiness.
  assert.equal(parsed.eta, '');
  assert.equal(parsed.speed, '');
});

test('destination and merger lines are recognized', () => {
  assert.deepEqual(
    parseProgressLine('[download] Destination: Video [abc123].mp4'),
    { destination: 'Video [abc123].mp4' }
  );
  assert.deepEqual(
    parseProgressLine('[Merger] Merging formats into "Video [abc123].mp4"'),
    { merging: 'Video [abc123].mp4' }
  );
  // yt-dlp может выдать в Merger полный путь — он и является итоговым файлом.
  assert.deepEqual(
    parseProgressLine('[Merger] Merging formats into "C:\\Users\\test\\Downloads\\Video [abc123].mp4"'),
    { merging: 'C:\\Users\\test\\Downloads\\Video [abc123].mp4' }
  );
});

test('an already downloaded file reports the path yt-dlp printed', () => {
  assert.deepEqual(
    parseProgressLine('[download] C:\\Users\\test\\Downloads\\Video [abc123].mp4 has already been downloaded'),
    { destination: 'C:\\Users\\test\\Downloads\\Video [abc123].mp4' }
  );
});

test('unrelated lines are ignored', () => {
  for (const line of ['[youtube] Extracting URL', '[info] Writing video metadata', 'WARNING: something']) {
    assert.equal(parseProgressLine(line), null, line);
  }
});

test('downloadVideo requires yt-dlp installed in the user profile', async () => {
  await assert.rejects(
    domain.downloadVideo('https://example.com/video.mp4'),
    /Не найден yt-dlp/,
    'download must report the missing profile component instead of using a bundled binary'
  );
});

test('downloadVideo rejects a non-http link before spawning', async () => {
  await assert.rejects(
    domain.downloadVideo('ftp://example.com/video.mp4'),
    /http|https/
  );
});

// --- Остановка загрузки при закрытии приложения ---
// Windows не убивает дочерний процесс вместе с родителем: домен держит
// реестр живых загрузок и гасит их деревьями, удаляя недокачанные файлы.
// Домен перезагружается с фейковым spawn и профилем, где установлен yt-dlp.
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-ytdlp-user-'));
const downloadsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-ytdlp-downloads-'));
const spawnCalls = [];
const children = [];

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.exitCode = null;
    this.signalCode = null;
    this.killedWith = null;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
  kill(signal) { this.killedWith = signal; return true; }
  unref() { return this; }
}

const fakeSpawn = (command, args, options) => {
  spawnCalls.push({ command, args, options });
  const child = new FakeChild();
  children.push(child);
  return child;
};

const patchedLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: false,
        getAppPath: () => root,
        getPath: name => (name === 'userData' ? userData : name === 'downloads' ? downloadsDirectory : '')
      }
    };
  }
  if (request === 'node:child_process') return { spawn: fakeSpawn };
  return patchedLoad.call(this, request, ...rest);
};
// Кеш чистится у всех подмодулей домена: иначе facade component-updates.js
// подхватит закешированный updates-storage с чужим моком electron.
for (const cached of fs.readdirSync(path.join(root, 'src', 'domains')).filter(name => name.endsWith('.js'))) {
  delete require.cache[path.join(root, 'src', 'domains', cached)];
}
const stopDomain = require(path.join(root, 'src', 'domains', 'media-download.js'));
Module._load = patchedLoad;

function installYtDlp() {
  const componentRoot = path.join(userData, 'components', 'yt-dlp');
  const versionDirectory = path.join(componentRoot, '2026.11.23@aaa');
  fs.mkdirSync(versionDirectory, { recursive: true });
  fs.writeFileSync(path.join(versionDirectory, 'yt-dlp.exe'), 'binary');
  fs.writeFileSync(path.join(componentRoot, 'current.json'), JSON.stringify({
    version: '2026.11.23',
    executable: '2026.11.23@aaa/yt-dlp.exe',
    checksum: 'a'.repeat(128),
    algorithm: 'sha512',
    checksumKind: 'executable',
    activatedAt: '2026-12-03T00:00:00.000Z'
  }));
}
installYtDlp();

const lastChild = () => children.at(-1);
const taskkillCall = () => spawnCalls.find(call => call.command === 'taskkill');

// На Windows дерево процессов гасит taskkill /T, пока родитель ещё жив:
// официальный yt-dlp.exe — PyInstaller one-file, и убийство только
// bootloader-а оставило бы рабочий процесс сиротой, который продолжает
// качать. child.kill — резерв на других платформах и при сбое taskkill.
const assertTreeKilled = (child, message = 'the download process must be killed') => {
  if (process.platform === 'win32') {
    const kill = taskkillCall();
    assert.ok(kill, message);
    assert.deepEqual(kill.args, ['/PID', String(child.pid), '/T', '/F']);
    assert.equal(child.killedWith, null, 'на Windows дерево убивает taskkill, а не прямой kill()');
  } else {
    assert.equal(child.killedWith, 'SIGKILL', message);
  }
};

test('closing during a download kills the process tree and removes partial files', async () => {
  spawnCalls.length = 0;
  const streamFile = path.join(downloadsDirectory, 'Video [abc123].f137.mp4');
  const mergedFile = path.join(downloadsDirectory, 'Video [abc123].mp4');
  fs.writeFileSync(streamFile, 'partial');
  fs.writeFileSync(mergedFile, 'partial');

  const downloading = stopDomain.downloadVideo('https://example.com/video.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] Destination: ${streamFile}\n`);
  child.stdout.emit('data', '[Merger] Merging formats into "Video [abc123].mp4"\n');

  const stopping = stopDomain.stopActiveYtDlpProcesses();
  assertTreeKilled(child, 'the download process must be killed');
  child.emit('exit', null, 'SIGKILL');
  assert.equal(await stopping, true);

  const taskkill = taskkillCall();
  assert.ok(taskkill, 'the whole tree must be killed, not only yt-dlp itself');
  assert.deepEqual(taskkill.args, ['/PID', '4242', '/T', '/F']);
  assert.equal(fs.existsSync(streamFile), false, 'a partial stream file must be deleted');
  assert.equal(fs.existsSync(mergedFile), false, 'a partial merged file must be deleted');

  child.emit('close', 1);
  await assert.rejects(downloading, /кодом 1/);
});

test('a download that already finished is left alone', async () => {
  spawnCalls.length = 0;
  const complete = path.join(downloadsDirectory, 'Done [xyz].mp4');
  fs.writeFileSync(complete, 'complete');

  const downloading = stopDomain.downloadVideo('https://example.com/done.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] Destination: ${complete}\n`);
  child.exitCode = 0; // процесс завершился сам, приложение об этом ещё не узнало

  assert.equal(await stopDomain.stopActiveYtDlpProcesses(), true);
  assert.equal(child.killedWith, null, 'a finished process must not be killed');
  assert.equal(fs.existsSync(complete), true, 'a finished file must not be deleted');

  child.emit('close', 0);
  const result = await downloading;
  assert.equal(result.ok, true);
});

test('a stuck download is reported as timed out and its partial files are removed', async () => {
  spawnCalls.length = 0;
  const partial = path.join(downloadsDirectory, 'Stuck [stuck].mp4');
  fs.writeFileSync(partial, 'partial');

  const downloading = stopDomain.downloadVideo('https://example.com/stuck.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] Destination: ${partial}\n`);

  assert.equal(await stopDomain.stopActiveYtDlpProcesses(), false, 'a process that ignores termination must time out');
  assertTreeKilled(child);
  assert.equal(fs.existsSync(partial), false, 'the timed-out download must not remain in Downloads');

  child.emit('close', 1);
  await assert.rejects(downloading, /кодом 1/);
});

test('stop with no active download reports success', async () => {
  assert.equal(await stopDomain.stopActiveYtDlpProcesses(), true);
});

// --- Отмена пользователем и таймаут зависшей загрузки ---

test('user cancellation kills the tree, removes partial files and rejects with a code', async () => {
  spawnCalls.length = 0;
  const partial = path.join(downloadsDirectory, 'Cancelled [cancel].mp4');
  fs.writeFileSync(partial, 'partial');

  const downloading = stopDomain.downloadVideo('https://example.com/cancel.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] Destination: ${partial}\n`);

  const cancelling = stopDomain.cancelActiveYtDlpDownloads();
  child.emit('exit', null, 'SIGKILL');
  const result = await cancelling;
  assert.equal(result.ok, true);
  assert.equal(result.cancelled, 1);
  assertTreeKilled(child, 'the download process must be killed');
  assert.equal(fs.existsSync(partial), false, 'a cancelled download must not leave partial files');

  child.emit('close', 1);
  await assert.rejects(downloading, error => error.code === 'downloadCancelled');
});

test('user cancellation removes every file starting with the video title, not only tracked ones', async () => {
  spawnCalls.length = 0;
  // Отслежен только один файл (строка Destination), но в Загрузках могут
  // лежать и другие файлы того же видео — докачанные форматы или файлы
  // с неожиданным расширением. Отмена удаляет ВСЁ, что начинается с названия
  // видео, и не трогает чужие файлы.
  const tracked = path.join(downloadsDirectory, 'Cancelled [cancel].f137.mp4');
  const untrackedFormat = path.join(downloadsDirectory, 'Cancelled [cancel].f251.webm');
  const untrackedFinal = path.join(downloadsDirectory, 'Cancelled [cancel].mp4');
  const foreign = path.join(downloadsDirectory, 'Foreign [other].mp4');
  for (const file of [tracked, untrackedFormat, untrackedFinal, foreign]) {
    fs.writeFileSync(file, 'data');
  }

  const downloading = stopDomain.downloadVideo('https://example.com/cancel.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] Destination: ${tracked}\n`);

  const cancelling = stopDomain.cancelActiveYtDlpDownloads();
  child.emit('exit', null, 'SIGKILL');
  const result = await cancelling;
  assert.equal(result.cancelled, 1);

  assert.equal(fs.existsSync(tracked), false, 'the tracked partial file must be removed');
  assert.equal(fs.existsSync(untrackedFormat), false, 'an untracked format file of the same video must be removed by title');
  assert.equal(fs.existsSync(untrackedFinal), false, 'an untracked final file of the same video must be removed by title');
  assert.equal(fs.existsSync(foreign), true, 'files of another video must survive');

  child.emit('close', 1);
  await assert.rejects(downloading, error => error.code === 'downloadCancelled');
});

test('yt-dlp prints UTF-8 so Cyrillic titles survive and cleanup works', async () => {
  spawnCalls.length = 0;
  // Регрессия: без --encoding utf-8 yt-dlp под piped-stdout вырезал
  // кириллицу из строк Destination — отслеженный путь вёл в никуда,
  // и отмена молча оставляла файлы в Загрузках.
  const tracked = path.join(downloadsDirectory, 'Трудный возраст [cyr].f398.mp4');
  const audio = path.join(downloadsDirectory, 'Трудный возраст [cyr].f251.webm');
  for (const file of [tracked, audio]) fs.writeFileSync(file, 'data');

  const downloading = stopDomain.downloadVideo('https://example.com/cyr.mp4');
  const child = lastChild();
  const { args } = spawnCalls[0];
  const encodingIndex = args.indexOf('--encoding');
  assert.ok(encodingIndex >= 0, 'yt-dlp must be told to print UTF-8');
  assert.equal(args[encodingIndex + 1], 'utf-8');

  child.stdout.emit('data', `[download] Destination: ${tracked}\n`);
  const cancelling = stopDomain.cancelActiveYtDlpDownloads();
  child.emit('exit', null, 'SIGKILL');
  const result = await cancelling;
  assert.equal(result.cancelled, 1);

  assert.equal(fs.existsSync(tracked), false, 'the tracked Cyrillic file must be removed');
  assert.equal(fs.existsSync(audio), false, 'other formats of the same Cyrillic title must be removed by title');

  child.emit('close', 1);
  await assert.rejects(downloading, error => error.code === 'downloadCancelled');
});

test('cancelling with no active download reports zero cancellations', async () => {
  assert.deepEqual(await stopDomain.cancelActiveYtDlpDownloads(), { ok: true, cancelled: 0 });
});

test('a stalled download with no output is killed after the stall timeout', async () => {
  spawnCalls.length = 0;
  const partial = path.join(downloadsDirectory, 'Silent [stall].mp4');
  fs.writeFileSync(partial, 'partial');
  stopDomain.setYtDlpStallTimeout(60);
  try {
    const downloading = stopDomain.downloadVideo('https://example.com/stall.mp4');
    const child = lastChild();
    child.stdout.emit('data', `[download] Destination: ${partial}\n`);

    await new Promise(resolve => setTimeout(resolve, 250));
    assertTreeKilled(child, 'a silent yt-dlp must be killed after the stall timeout');
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', 1);
    await assert.rejects(downloading, error => error.code === 'downloadStalled');
    assert.equal(fs.existsSync(partial), false, 'a stalled download must not leave partial files');
  } finally {
    stopDomain.setYtDlpStallTimeout(5 * 60 * 1000);
  }
});

test('live progress output keeps a download alive past the stall timeout', async () => {
  spawnCalls.length = 0;
  stopDomain.setYtDlpStallTimeout(60);
  try {
    const downloading = stopDomain.downloadVideo('https://example.com/slow.mp4');
    const child = lastChild();
    // Вывод приходит чаще таймаута: загрузка не считается зависшей, даже
    // если идёт медленнее обычного.
    const interval = setInterval(() => {
      child.stdout.emit('data', '[download]   1.0% of ~1.00MiB\n');
    }, 20);
    await new Promise(resolve => setTimeout(resolve, 250));
    clearInterval(interval);
    assert.equal(child.killedWith, null, 'a download with live output must not be killed');
    child.emit('close', 0);
    const result = await downloading;
    assert.equal(result.ok, true);
  } finally {
    stopDomain.setYtDlpStallTimeout(5 * 60 * 1000);
  }
});

test('a partial file outside Downloads is refused', async () => {
  spawnCalls.length = 0;
  const outside = path.join(userData, 'escape.mp4');
  fs.writeFileSync(outside, 'partial');

  const downloading = stopDomain.downloadVideo('https://example.com/escape.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] Destination: ${outside}\n`);

  const stopping = stopDomain.stopActiveYtDlpProcesses();
  child.emit('exit', null, 'SIGKILL');
  assert.equal(await stopping, true);
  assertTreeKilled(child);
  assert.equal(fs.existsSync(outside), true, 'nothing outside Downloads may be deleted');

  child.emit('close', 1);
  await assert.rejects(downloading, /кодом 1/);
});

test('a destination split between stdout chunks is still recognized', async () => {
  spawnCalls.length = 0;
  const file = path.join(downloadsDirectory, 'Split [s1].mp4');
  const downloading = stopDomain.downloadVideo('https://example.com/split.mp4');
  const child = lastChild();
  child.stdout.emit('data', '[download] Desti');
  child.stdout.emit('data', `nation: ${file}\n`);
  child.emit('close', 0);

  const result = await downloading;
  assert.equal(result.file, file);
});

test('an already downloaded file returns its real path', async () => {
  spawnCalls.length = 0;
  const file = path.join(downloadsDirectory, 'Known [k1].mp4');
  const downloading = stopDomain.downloadVideo('https://example.com/known.mp4');
  const child = lastChild();
  child.stdout.emit('data', `[download] ${file} has already been downloaded\n`);
  child.emit('close', 0);

  const result = await downloading;
  assert.equal(result.file, file);
});

test('a successful download without a destination never returns the template', async () => {
  spawnCalls.length = 0;
  const downloading = stopDomain.downloadVideo('https://example.com/silent.mp4');
  lastChild().emit('close', 0);

  const result = await downloading;
  assert.equal(result.file, '', 'the output template with %(title) is not a file path');
});