// События main → renderer: контрактные тесты проверяли только наличие пары
// «канал ↔ отправитель», но не содержимое. Здесь каждый эмиттер прогоняется
// по-настоящему и payload сверяется по форме и значениям.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');

// Окно-рекордер: всё, что домен отправляет в интерфейс, оседает в sent.
function recordingWindow(id = 42) {
  const sent = [];
  const webContents = new EventEmitter();
  webContents.id = id;
  webContents.sent = sent;
  webContents.send = (channel, payload) => sent.push({ channel, payload });
  webContents.isDestroyed = () => false;
  webContents.getURL = () => 'file:///index.html';
  const window = {
    webContents,
    isDestroyed: () => false,
    isMinimized: () => false,
    loadFile: () => Promise.resolve(),
    destroy() { this.destroyed = true; },
    destroyed: false
  };
  return { window, sent };
}

// Загружает домен(ы) с моком electron (и, опционально, дочерних процессов).
// Кеш чистится у всех доменов: иначе зависимости подхватывают чужой мок
// electron (и чужой userData) от предыдущего теста. Несколько путей грузятся
// одним вызовом, чтобы их общие зависимости (settings, component-updates)
// остались одним экземпляром.
function loadDomains(relativePaths, { electron, childProcess } = {}) {
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return electron;
    if (request === 'node:child_process' && childProcess) return childProcess;
    return originalLoad.call(this, request, ...rest);
  };
  const modulesDirectory = path.join(root, 'src', 'domains');
  for (const file of fs.readdirSync(modulesDirectory).filter(name => name.endsWith('.js'))) {
    delete require.cache[path.join(modulesDirectory, file)];
  }
  for (const relativePath of relativePaths) {
    delete require.cache[path.join(root, relativePath)];
  }
  const domains = relativePaths.map(relativePath => require(path.join(root, relativePath)));
  Module._load = originalLoad;
  return domains;
}

function loadDomain(relativePath, options) {
  return loadDomains([relativePath], options)[0];
}

const tempUserData = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-events-user-'));
const tempDownloads = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-events-downloads-'));

// --- files:import-progress ---
test('import reports progress for every file it accepts', async () => {
  const userData = tempUserData();
  const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-events-source-'));
  const files = ['first.mp3', 'second.wav', 'third.ogg'].map(name => {
    const filePath = path.join(sourceDirectory, name);
    fs.writeFileSync(filePath, 'audio-bytes');
    return filePath;
  });

  const electron = {
    app: {
      isPackaged: false,
      getAppPath: () => root,
      getPath: name => (name === 'userData' ? userData : ''),
      getName: () => 'Hjvfy Discord Audio Bot'
    },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async value => `enc:${value}`,
      decryptStringAsync: async value => value.replace(/^enc:/, '')
    },
    BrowserWindow: class {},
    ipcMain: { on() {}, handle() {} },
    dialog: {},
    session: {}
  };
  const [mediaImport, settings] = loadDomains(['src/domains/media-import.js', 'src/domains/settings.js'], { electron });
  await settings.initializeSettingsDatabase();
  // Импорт адресуется плейлисту: каждый плейлист — своя библиотека.
  const playlist = await settings.createPlaylist('Вечернее');
  const { window, sent } = recordingWindow();
  mediaImport.setMainWindow(window);

  const result = await mediaImport.importAndPersistMediaPaths(files, playlist.id);
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  assert.equal(result.files.length, 3);
  for (const track of result.files) {
    assert.equal(track.managedFile, true, 'imported audio is stored as an app-managed copy');
    assert.notEqual(track.path, track.sourcePath, 'playback uses the managed copy, not the source path');
    assert.equal(fs.readFileSync(track.path, 'utf8'), 'audio-bytes');
  }
  assert.ok(files.every(filePath => fs.existsSync(filePath)), 'original audio files remain untouched');

  assert.deepEqual(
    sent.map(entry => ({ channel: entry.channel, payload: entry.payload })),
    files.map((filePath, index) => ({
      channel: 'files:import-progress',
      payload: { current: index + 1, total: 3, name: path.basename(filePath) }
    }))
  );
});

// --- ytdlp:progress ---
function ytdlpHarness() {
  const userData = tempUserData();
  const downloads = tempDownloads();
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

  const children = [];
  class FakeChild extends EventEmitter {
    constructor() {
      super();
      this.pid = 4242;
      this.exitCode = null;
      this.killedWith = null;
      this.stdout = new EventEmitter();
      this.stderr = new EventEmitter();
      children.push(this);
    }
    kill(signal) { this.killedWith = signal; return true; }
    unref() { return this; }
  }
  const childProcess = { spawn: () => new FakeChild() };

  const electron = {
    app: {
      isPackaged: false,
      getAppPath: () => root,
      getPath: name => (name === 'userData' ? userData : name === 'downloads' ? downloads : '')
    }
  };
  const mediaDownload = loadDomain('src/domains/media-download.js', { electron, childProcess });
  const { window, sent } = recordingWindow();
  mediaDownload.setMainWindow(window);
  return { mediaDownload, sent, children, downloads };
}

test('download streams every progress phase to the window', async () => {
  const h = ytdlpHarness();
  const url = 'https://example.com/video.mp4';
  const downloading = h.mediaDownload.downloadVideo(url);
  await Promise.resolve();
  const child = h.children[0];

  child.stdout.emit('data', `[download] Destination: ${path.join(h.downloads, 'Video [abc].f137.mp4')}\n`);
  child.stdout.emit('data', '[download]  42.0% of ~125.36MiB at  8.10MiB/s ETA 00:15\n');
  child.stdout.emit('data', '[Merger] Merging formats into "Video [abc].mp4"\n');
  child.emit('close', 0);

  const result = await downloading;
  assert.equal(result.ok, true);
  assert.deepEqual(
    h.sent.map(entry => [entry.channel, entry.payload]),
    [
      ['ytdlp:progress', { phase: 'started', url }],
      ['ytdlp:progress', { phase: 'progress', percent: 42, size: '125.36MiB', speed: '8.10MiB/s', eta: '00:15', url }],
      // Merging-сообщение несёт только файл: url в него не входит (renderer этого и не ждёт).
      ['ytdlp:progress', { phase: 'merging', file: 'Video [abc].mp4' }],
      ['ytdlp:progress', { phase: 'finished', url, file: path.join(h.downloads, 'Video [abc].mp4') }]
    ]
  );
});

test('a failed download reports the error phase with yt-dlp output', async () => {
  const h = ytdlpHarness();
  const url = 'https://example.com/broken.mp4';
  const downloading = h.mediaDownload.downloadVideo(url);
  await Promise.resolve();
  const child = h.children[0];

  child.stderr.emit('data', 'ERROR: unable to download video\n');
  child.emit('close', 1);

  await assert.rejects(downloading, /ERROR: unable to download video/);
  const error = h.sent.at(-1);
  assert.equal(error.channel, 'ytdlp:progress');
  assert.equal(error.payload.phase, 'error');
  assert.equal(error.payload.url, url);
  assert.match(error.payload.message, /ERROR: unable to download video/);
});

// --- updates:status ---
test('component updates publish the app and component state on start', async () => {
  process.env.HDAB_DISABLE_COMPONENT_UPDATES = '1';
  const userData = tempUserData();
  fs.mkdirSync(path.join(userData, 'components'), { recursive: true });
  const electron = {
    app: {
      isPackaged: false,
      getAppPath: () => root,
      getVersion: () => '9.9.9',
      getPath: name => (name === 'userData' ? userData : name === 'appData' ? userData : '')
    }
  };
  const componentUpdates = loadDomain('src/domains/component-updates.js', { electron });
  const { window, sent } = recordingWindow();
  componentUpdates.setMainWindow(window);

  componentUpdates.initialize();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'updates:status');
  assert.deepEqual(sent[0].payload.app, {
    version: '9.9.9',
    packaged: false,
    platform: process.platform
  });
  const emptyComponent = {
    status: 'idle',
    version: '',
    path: '',
    source: 'missing',
    latest: '',
    progress: 0,
    errorCode: '',
    checkedAt: null
  };
  assert.deepEqual(sent[0].payload.components.ytDlp, emptyComponent);
  assert.deepEqual(sent[0].payload.components.ffmpeg, emptyComponent);
});

// --- discord:status ---
test('discord status publishes the full state and merges patches', () => {
  const sent = [];
  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.id = 1;
      this.webContents.send = (channel, payload) => sent.push({ channel, payload });
      this.webContents.isDestroyed = () => false;
      this.webContents.setWindowOpenHandler = () => {};
      this.destroyed = false;
    }
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
  }
  const electron = {
    app: new EventEmitter(),
    BrowserWindow: FakeWindow,
    dialog: {},
    session: {}
  };
  const appWindow = loadDomain('src/domains/app-window.js', { electron });
  appWindow.createWindow();

  appWindow.publishDiscordState({
    phase: 'connected',
    code: 'connectedToChannel',
    args: { channel: 'General' },
    message: 'Подключено к General.',
    guild: { id: 'g1', name: 'Guild' },
    channel: { id: 'c1', name: 'General' },
    audio: 'ok',
    attempt: 2
  });
  assert.deepEqual(sent.at(-1), {
    channel: 'discord:status',
    payload: {
      status: 'connected',
      message: 'Подключено к General.',
      code: 'connectedToChannel',
      args: { channel: 'General' },
      guild: { id: 'g1', name: 'Guild' },
      channel: { id: 'c1', name: 'General' },
      audio: 'ok',
      audioCapture: 'idle',
      audioError: '',
      attempt: 2
    }
  });

  // Патч мержится: потеря голоса не стирает сервер и канал сессии.
  appWindow.publishDiscordState({ phase: 'error', code: 'voiceLost', audio: 'failed' });
  assert.equal(sent.at(-1).payload.guild.id, 'g1');
  assert.equal(sent.at(-1).payload.audio, 'failed');
  appWindow.publishDiscordState({ audioCapture: 'recovering', audioError: 'capture window restarting' });
  assert.equal(sent.at(-1).payload.audioCapture, 'recovering');
  assert.equal(sent.at(-1).payload.audioError, 'capture window restarting');

  // Сброс возвращает всё к «не подключено».
  appWindow.resetDiscordState();
  appWindow.publishDiscordState();
  assert.deepEqual(sent.at(-1).payload, {
    status: 'disconnected',
    message: '',
    code: '',
    args: {},
    guild: null,
    channel: null,
    audio: 'idle',
    audioCapture: 'idle',
    audioError: '',
    attempt: 0
  });
});