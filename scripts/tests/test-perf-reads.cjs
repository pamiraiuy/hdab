// P8 (производительность): чтение библиотеки не блокирует event loop main
// синхронными stat'ами, а нативный Opus-энкодер прогревается при старте, а не
// в момент подключения бота.
//
// 1) Поведенческий тест на настоящем settings.js (временная база): available у
//    треков определяется пакетно через fs.promises.stat — fs.existsSync во
//    время loadPlaylists/loadPlaylistTracks не вызывается вообще, флаги
//    корректны для существующего и удалённого файла.
// 2) warmUpOpusEncoder срезается из discord-voice.js и исполняется в vm с
//    фейковым prism: энкодер создаётся и сразу уничтожается, а ошибка прогрева
//    не выбрасывается наружу (createOpusPipeline повторит попытку при connect).
// 3) Контракты исходников: async-сигнатуры читалок, пакетный existingPaths,
//    отсутствие fs.existsSync в телах читалок, main.js await'ит loadPlaylists
//    и зовёт warmUpOpusEncoder при старте.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const readSrc = file => fs.readFileSync(path.join(root, file), 'utf8');
// Читатели библиотеки после декомпозиции живут в settings-library.js.
const settingsSource = readSrc('src/domains/settings-library.js');
const mainSource = readSrc('src/main.js');
const voiceSource = readSrc('src/domains/discord-voice.js');

// --- Часть 1: настоящий settings.js на временной базе -----------------------

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-perf-reads-'));
const userDataPath = path.join(tempRoot, 'userData');
const appDataPath = path.join(tempRoot, 'appData');
const sourcesDirectory = path.join(tempRoot, 'music');
fs.mkdirSync(userDataPath, { recursive: true });
fs.mkdirSync(sourcesDirectory, { recursive: true });

const appStub = {
  isPackaged: false,
  getAppPath: () => tempRoot,
  getPath: name => {
    if (name === 'appData') return appDataPath;
    if (name === 'userData') return userDataPath;
    if (name === 'exe') return path.join(tempRoot, 'hdab.exe');
    return tempRoot;
  }
};
const electronStub = {
  app: appStub,
  ipcMain: { handle() {}, on() {} },
  BrowserWindow: class {},
  dialog: { showErrorBox() {} },
  webContents: { getAllWebContents: () => [] },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptStringAsync: async value => ({
      result: Buffer.from(value).toString('utf8').replace(/^enc:/, ''),
      shouldReEncrypt: false
    })
  },
  protocol: { registerSchemesAsPrivileged() {}, handle() {} }
};
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return electronStub;
  return originalLoad.apply(this, arguments);
};
require('sql.js/dist/sql-wasm-inline.js');

function sourceFile(name) {
  const filePath = path.join(sourcesDirectory, name);
  fs.writeFileSync(filePath, 'audio');
  return { name, path: filePath, sourcePath: filePath };
}

test('library reads mark availability via one batched async stat pass, never fs.existsSync', async () => {
  const I = require(path.join(root, 'src', 'domains', 'settings.js'));
  await I.initializeSettingsDatabase();

  const playlist = await I.createPlaylist('Библиотека');
  const imported = await I.persistImportedPlaylistTracks(playlist.id, [sourceFile('one.mp3'), sourceFile('two.flac')]);
  assert.equal(imported.tracks.length, 2);
  assert.ok(imported.tracks.every(track => track.available), 'freshly imported files are available');

  // Один файл исчезает с диска: флаг должен отразить это после перезагрузки.
  fs.rmSync(path.join(sourcesDirectory, 'one.mp3'));

  // existsSync считаем только во время чтений: инициализация базы закончена.
  const realExistsSync = fs.existsSync;
  let syncStatCalls = 0;
  fs.existsSync = (...args) => {
    syncStatCalls += 1;
    return realExistsSync(...args);
  };
  try {
    const playlists = await I.loadPlaylists();
    const tracks = await I.loadPlaylistTracks(playlist.id);
    assert.equal(syncStatCalls, 0, 'loadPlaylists/loadPlaylistTracks must not call fs.existsSync');
    assert.equal(playlists[0].trackCount, 2);
    assert.deepEqual(
      playlists[0].tracks.map(track => [track.name, track.available]),
      [['one.mp3', false], ['two.flac', true]]
    );
    assert.deepEqual(
      tracks.map(track => [track.name, track.available]),
      [['one.mp3', false], ['two.flac', true]]
    );
  } finally {
    fs.existsSync = realExistsSync;
    I.closeSettingsDatabase();
  }
});

// --- Часть 2: warmUpOpusEncoder в vm с фейковым prism ------------------------

function sliceWarmUp() {
  const match = voiceSource.match(/^function warmUpOpusEncoder\(\) \{[\s\S]*?^\}/m);
  assert.ok(match, 'warmUpOpusEncoder not found in discord-voice.js');
  return match[0];
}

function runWarmUp(prism) {
  const configured = [];
  const sandbox = {
    prism,
    SAMPLE_RATE: 48_000,
    CHANNELS: 2,
    OPUS_FRAME_SAMPLES: 960,
    console,
    configureOpusEncoder(encoder) { configured.push(encoder); }
  };
  vm.runInNewContext(`${sliceWarmUp()}\nthis.warmUpOpusEncoder = warmUpOpusEncoder;`, sandbox);
  sandbox.warmUpOpusEncoder();
  return { sandbox, configured };
}

test('opus warm-up creates and destroys one encoder', () => {
  let constructions = 0;
  let destroyed = 0;
  const { configured } = runWarmUp({
    opus: {
      Encoder: class {
        constructor() { constructions += 1; }
        destroy() { destroyed += 1; }
      }
    }
  });
  assert.equal(constructions, 1);
  assert.equal(destroyed, 1);
  assert.equal(configured.length, 1, 'the warm-up encoder is configured like the pipeline encoder');
});

test('a failing opus warm-up is swallowed (connect retries with a clear error)', () => {
  runWarmUp({
    opus: {
      Encoder: class {
        constructor() { throw new Error('native module missing'); }
      }
    }
  });
});

// --- Часть 3: контракты исходников ------------------------------------------

test('track readers are async and batched; no per-track existsSync remains', () => {
  assert.match(settingsSource, /async function existingPaths\(/);
  assert.match(settingsSource, /async function readLibraryTracks\(/);
  assert.match(settingsSource, /async function loadPlaylistTracks\(/);
  assert.match(settingsSource, /async function loadPlaylists\(/);
  const readers = [
    ['async function readLibraryTracks(', 'async function loadPlaylistTracks('],
    ['async function loadPlaylists(', 'async function createPlaylist('],
    ['async function persistImportedPlaylistTracks(', 'async function removePlaylistTrack(']
  ];
  for (const [start, end] of readers) {
    const from = settingsSource.indexOf(start);
    const to = settingsSource.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `missing slice: ${start}`);
    const body = settingsSource.slice(from, to);
    assert.ok(!body.includes('fs.existsSync'), `${start} must not use synchronous existsSync`);
    assert.ok(body.includes('existingPaths('), `${start} must use the batched existingPaths helper`);
  }
  assert.match(mainSource, /await loadPlaylists\(\)/, 'playlists:load must await the async loadPlaylists');
});

test('main warms up the opus encoder at startup and the voice domain exports it', () => {
  assert.match(voiceSource, /function warmUpOpusEncoder\(\)/);
  assert.match(voiceSource, /warmUpOpusEncoder,/);
  assert.match(voiceSource, /new prism\.opus\.Encoder\(/);
  assert.match(mainSource, /warmUpOpusEncoder\(\)/, 'main.js must call warmUpOpusEncoder() during startup');
  assert.match(mainSource, /warmUpOpusEncoder\s*\}\s*=\s*voiceDomain/, 'main.js must import warmUpOpusEncoder from the voice domain');
});
