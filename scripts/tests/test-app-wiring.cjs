// Сквозная проверка проводов: грузит НАСТОЯЩИЙ src/main.js с моком Electron и
// вызывает реальный IPC-обработчик discord:connect. Нарезанные по маркерам
// тесты и статические контракты такой обрыв не видят: именно отсутствующий
// require в домене голоса ронял connect с ReferenceError.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const { EventEmitter } = require('node:events');
const { test, afterEach } = require('node:test');
const baselineProcessListeners = new Map(['uncaughtException', 'unhandledRejection'].map(event => [
  event,
  new Set(process.listeners(event))
]));
afterEach(() => {
  for (const [event, baseline] of baselineProcessListeners) {
    for (const listener of process.listeners(event)) {
      if (!baseline.has(listener)) process.removeListener(event, listener);
    }
  }
});

const root = path.resolve(__dirname, '..', '..');
// Тест запускает настоящий main.js: автопроверка компонентов не должна уходить
// в сеть, даже если набор запущен вручную, а не через run-tests.
process.env.HDAB_DISABLE_COMPONENT_UPDATES = '1';
const APP_CHANNELS = [
  'playlists:import', 'playlists:import-dropped', 'playlists:load', 'playlists:create',
  'playlists:rename', 'playlists:delete', 'playlists:remove-track',
  'playlists:reorder',
  'audio-capture:start-browser', 'audio-capture:stop-browser', 'audio-capture:set-browser-volume',
  'ytdlp:download', 'ytdlp:cancel',
  'app:info',
  'app-language:load', 'app-language:save', 'discord:settings:load', 'discord:discover',
  'discord:discover-channels', 'discord:connect', 'discord:disconnect',
  'audio-volume:load', 'audio-volume:save-music', 'audio-volume:save-browser',
  'updates:state', 'updates:check',
  'theme:load', 'theme:save'
];

// Electron вне приложения недоступен: мок покрывает ровно тот API, который
// main.js и домены трогают при инициализации.
function mockElectron(userData) {
  const handlers = new Map();
  const created = [];
  let startupError = null;
  let _connectResult = { ok: true };

  class BrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.webContents = new EventEmitter();
      this.webContents.id = 42;
      this.webContents.session = {
        setPermissionRequestHandler() {}, setPermissionCheckHandler() {}
      };
      this.webContents.isDestroyed = () => false;
      this.webContents.getURL = () => 'file:///index.html';
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = () => {};
      this.destroyed = false;
      created.push(this);
    }
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    setMenu() {}
    show() {}
    focus() {}
    isMinimized() { return false; }
    restore() {}
    getBounds() { return { x: 0, y: 0, width: 1180, height: 780 }; }
    isMaximized() { return false; }
    maximize() {}
    isDestroyed() { return this.destroyed; }
  }

  const app = new EventEmitter();
  app.commandLine = { appendSwitch() {} };
  app.requestSingleInstanceLock = () => true;
  app.getPath = name => (name === 'userData' ? userData : userData);
  app.getAppPath = () => root;
  app.getVersion = () => '1.0.0';
  app.getName = () => 'Hjvfy Discord Audio Bot';
  app.isPackaged = false;
  app.quit = () => {};
  let readyResolve;
  app.whenReady = () => new Promise(resolve => { readyResolve = resolve; });

  // Настройки мока для тестов обработчиков: диалог выбора файлов и fromId.
  let openDialogResult = { canceled: true, filePaths: [] };
  let fromIdResult = null;
  const listeners = new Map();

  return {
    electron: {
      app,
      BrowserWindow,
      ipcMain: {
        handle: (channel, fn) => handlers.set(channel, fn),
        on(channel, fn) {
          if (!listeners.has(channel)) listeners.set(channel, []);
          listeners.get(channel).push(fn);
        },
        once() {}, removeHandler() {}, removeAllListeners() {}
      },
      // Ошибка запуска показывается диалогом: мок запоминает её, чтобы тест упал
      // сразу с текстом, а не повис на ожидании окна.
      dialog: {
        showErrorBox: (...args) => { startupError = args.join(' '); },
        showOpenDialog: async () => openDialogResult
      },
      webContents: { fromId: () => fromIdResult },
      protocol: { registerSchemesAsPrivileged() {}, handle() {} },
      session: {
        defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }
      },
      safeStorage: {
        isEncryptionAvailable: () => true,
        isAsyncEncryptionAvailable: async () => true,
        encryptString: value => Buffer.from(`enc:${value}`),
        decryptString: value => String(value).replace(/^enc:/, ''),
        encryptStringAsync: async value => `enc:${value}`,
        decryptStringAsync: async value => String(value).replace(/^enc:/, '')
      }
    },
    handlers,
    listeners,
    created,
    delegatedLocalAudio: [],
    getStartupError() { return startupError; },
    resolveReady() { if (readyResolve) readyResolve(); },
    setOpenDialogResult(result) { openDialogResult = result; },
    setFromIdResult(contents) { fromIdResult = contents; },
    setConnectResult(result) { _connectResult = result; }
  };
}

// discord.js остаётся настоящим, кроме Client: логин должен отказать сразу и
// без сети, чтобы проверка была детерминированной.
function stubDiscordClient() {
  const real = require('discord.js');
  const tokenError = Object.assign(new Error('invalid token'), { code: 'TokenInvalid' });
  class FakeClient {
    constructor(options) { this.options = options; this.user = { id: 'bot', tag: 'bot#0001' }; }
    login() { return Promise.reject(tokenError); }
    async destroy() {}
    on() {}
    once() {}
  }
  return { ...real, Client: FakeClient };
}

// Загрузчик требований остаётся пропатченным до конца набора: main.js зовёт
// require('electron') и внутри асинхронного whenReady, после возврата-loader
// настоящий модуль Electron отдал бы строку пути вместо API.
const originalLoad = Module._load;
test.after(() => { Module._load = originalLoad; });

function loadApplication() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-wiring-'));
  const mocked = mockElectron(userData);
  const discord = stubDiscordClient();
  const mainPath = path.join(root, 'src', 'main.js');

  Module._load = function patched(request, ...rest) {
    if (request === 'electron') return mocked.electron;
    if (request === 'discord.js') return discord;
    const loaded = originalLoad.call(this, request, ...rest);
    // Окно захвата не поднимаем: остальной API аудио-домена остаётся настоящим.
    if (String(request).endsWith('domains/audio-capture.js')) {
      return Object.assign({}, loaded, {
        // Менеджер обязан встать и в модульный синглтон: настоящий
        // startBrowserAudioCapture работает через него, а не через возврат.
        createCaptureManager: () => {
          const manager = {
            waitUntilReady: () => Promise.resolve(),
            get captureWindow() { return null; },
            addSource: () => Promise.resolve(),
            stopSource() {}, setGain() {}, destroy() {},
            get sources() { return []; }
          };
          loaded.setCaptureManager(manager);
          return manager;
        },
        startIdleWatchdog() {}, stopIdleWatchdog() {},
        handleLocalAudioPlaying: playing => { mocked.delegatedLocalAudio.push(playing); },
        resumeCaptureForPlayback: () => { mocked.captureResumes = (mocked.captureResumes || 0) + 1; return true; },
        restartCaptureForPlayback: () => { mocked.captureRestarts = (mocked.captureRestarts || 0) + 1; return true; },
        getIdleState: () => ({ localPlaying: false })
      });
    }
    return loaded;
  };

  // Каждая загрузка — свежее приложение: кеш исходников проекта чистится
  // целиком, иначе домены держат мок и состояние предыдущего теста.
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root)) delete require.cache[key];
  }
  require(mainPath);

  return { ...mocked, userData };
}

// Окно создаётся в конце инициализации, а инициализация базы (sql-wasm) может
// занять больше секунды: ждём появления окна, а не фиксированную паузу.
// Ошибка инициализации (диалог запуска) роняет тест сразу, с текстом.
async function waitForWindow(app, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!app.created.length && Date.now() < deadline) {
    if (app.getStartupError()) assert.fail(app.getStartupError());
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!app.created.length && app.getStartupError()) assert.fail(app.getStartupError());
  return app.created[0];
}
async function settleStartup(app) {
  app.resolveReady();
  await new Promise(resolve => setImmediate(resolve));
  return waitForWindow(app);
}

test('main.js registers every IPC channel', () => {
  const app = loadApplication();
  assert.deepEqual([...app.handlers.keys()].sort(), [...APP_CHANNELS].sort());
});

test('main.js installs background error handlers', () => {
  const mainSource = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  assert.match(mainSource, /process\.on\(['"]uncaughtException['"],/);
  assert.match(mainSource, /process\.on\(['"]unhandledRejection['"],/);
});

test('discord:connect runs through the real domains and reports a rejected token', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  assert.ok(window, 'createWindow must produce a window');
  const connect = app.handlers.get('discord:connect');
  assert.equal(typeof connect, 'function', 'discord:connect must be registered');

  const result = await connect(
    { sender: window.webContents },
    { token: 'probe-token', guildId: 'guild', channelId: 'channel' }
  );
  // Путь прошёл: чистка сессии, вход, отказ токена и маппинг ошибки — всё
  // через настоящие домены. Раньше здесь падал setDiscordClient.
  assert.equal(result.ok, false);
  assert.equal(result.code, 'discordTokenInvalid');
});

test('discord:discover rejects an invalid token through the real domain', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const discover = app.handlers.get('discord:discover');
  const result = await discover(
    { sender: window.webContents },
    { token: 'probe-token' }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'discordTokenInvalid');
});

// --- Поведение обработчиков: guard, делегация и контракты ответов ---
test('app:info reports the package version and the host platform', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const info = await app.handlers.get('app:info')({ sender: window.webContents });
  // Версия честная: из package.json, без вычислений от источника сборки.
  assert.deepEqual(info, { version: '1.0.0', packaged: false, platform: process.platform });
  await assert.rejects(
    app.handlers.get('app:info')({ sender: {} }),
    /Недопустимый источник/,
    'app:info must refuse a foreign sender'
  );
});

test('every invoke handler rejects a foreign sender', async () => {
  const app = loadApplication();
  await settleStartup(app);
  for (const [channel, handler] of app.handlers) {
    await assert.rejects(
      handler({ sender: { id: 'not-the-app-window' } }, {}),
      /Недопустимый источник/,
      `${channel} must refuse a foreign sender`
    );
  }
});

test('the library reads back empty and refuses a mismatched reorder', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);

  assert.deepEqual(await app.handlers.get('playlists:load')({ sender: window.webContents }), {
    ok: true,
    playlists: []
  });
  // Всё, что адресует плейлист, отсекает несуществующий id: состав, порядок,
  // импорт и переименование.
  await assert.rejects(
    app.handlers.get('playlists:rename')({ sender: window.webContents }, 'ghost-id', 'Имя'),
    /плейлист/i
  );
  await assert.rejects(
    app.handlers.get('playlists:reorder')({ sender: window.webContents }, 'ghost-id', ['ghost']),
    /плейлист/i
  );
  // Импорт отвечает отчётом, а не исключением: интерфейс показывает ошибки
  // строкой, поэтому чужой плейлист — отказ в errors, а не диалог сбоя.
  const missingImport = await app.handlers.get('playlists:import-dropped')({ sender: window.webContents }, 'ghost-id', []);
  assert.deepEqual(missingImport.files, []);
  assert.match(missingImport.errors.join(' '), /плейлист/i);
});

test('playlists are standalone libraries round-tripping through the database', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const load = app.handlers.get('playlists:load');
  const create = app.handlers.get('playlists:create');
  const rename = app.handlers.get('playlists:rename');
  const removeTrack = app.handlers.get('playlists:remove-track');
  const reorder = app.handlers.get('playlists:reorder');
  const removePlaylist = app.handlers.get('playlists:delete');
  const importDropped = app.handlers.get('playlists:import-dropped');

  const created = await create({ sender: window.webContents }, 'Вечернее');
  assert.equal(created.name, 'Вечернее');
  assert.deepEqual(created.tracks, []);
  assert.equal(created.trackCount, 0);

  // Импорт в чужой плейлист — отказ: трек обязан иметь библиотеку.
  const missingImport = await importDropped({ sender: window.webContents }, 'ghost-id', []);
  assert.deepEqual(missingImport.files, []);
  assert.match(missingImport.errors.join(' '), /плейлист/i);
  // Удаление трека из чужого плейлиста не удаляет ничего.
  const foreignRemoval = await removeTrack({ sender: window.webContents }, 'ghost-id', 'ghost-track');
  assert.equal(foreignRemoval.ok, false);
  assert.equal(foreignRemoval.removed, false);
  // Порядок в чужом плейлисте тоже не пишется.
  await assert.rejects(
    reorder({ sender: window.webContents }, 'ghost-id', ['ghost']),
    /плейлист/i
  );

  const renamed = await rename({ sender: window.webContents }, created.id, 'Новое имя');
  assert.deepEqual(renamed, { ok: true, id: created.id, name: 'Новое имя' });

  // Пустой плейлист читается обратно: состав и счётчик согласованы.
  let state = await load({ sender: window.webContents });
  assert.equal(state.ok, true);
  assert.equal(state.playlists.length, 1);
  assert.deepEqual(state.playlists[0].tracks, []);
  assert.equal(state.playlists[0].trackCount, 0);
  assert.equal(state.playlists[0].name, 'Новое имя');

  await assert.rejects(
    rename({ sender: window.webContents }, created.id, '   '),
    /название/i
  );
  // Несуществующий плейлист — отчёт об отказе, а не ошибка: интерфейсу не на
  // что показывать диалог «сбой».
  const missing = await removePlaylist({ sender: window.webContents }, 'no-such-playlist');
  assert.equal(missing.ok, false);
  assert.equal(missing.removed, false);

  const deleted = await removePlaylist({ sender: window.webContents }, created.id);
  assert.deepEqual(deleted, { ok: true, removed: true, removedTracks: 0 });
  state = await load({ sender: window.webContents });
  assert.deepEqual(state.playlists, []);
});

test('the interface language round-trips through the database', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const save = app.handlers.get('app-language:save');
  const load = app.handlers.get('app-language:load');

  assert.deepEqual(await save({ sender: window.webContents }, 'en'), { language: 'en' });
  assert.deepEqual(await load({ sender: window.webContents }), { language: 'en' });
  await assert.rejects(
    save({ sender: window.webContents }, 'de'),
    /поддерживаются только русский и английский/i
  );
});

test('discord settings report no saved profile without leaking the token', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const result = await app.handlers.get('discord:settings:load')({ sender: window.webContents });
  assert.equal(result.ok, true);
  assert.equal(result.found, false);
  assert.equal(result.hasToken, false);
  assert.equal(result.guildId, '');
  assert.equal('token' in result, false, 'the token never crosses to the renderer');
});

test('the file picker imports into the selected playlist', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const playlist = await app.handlers.get('playlists:create')({ sender: window.webContents }, 'Вечернее');
  const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-pick-'));
  const filePaths = ['one.mp3', 'two.flac'].map(name => {
    const filePath = path.join(sourceDirectory, name);
    fs.writeFileSync(filePath, 'audio');
    return filePath;
  });
  app.setOpenDialogResult({ canceled: false, filePaths });

  const result = await app.handlers.get('playlists:import')({ sender: window.webContents }, playlist.id);
  assert.deepEqual(result.errors, []);
  assert.equal(result.files.length, 2);
  assert.equal(result.files[0].name, 'one.mp3');

  // Треки принадлежат выбранному плейлисту: ни одного в общей куче.
  const loaded = await app.handlers.get('playlists:load')({ sender: window.webContents });
  assert.equal(loaded.playlists.length, 1);
  assert.equal(loaded.playlists[0].trackCount, 2, 'the import lands in the addressed playlist');

  // Отмена диалога — пустой результат без ошибок.
  app.setOpenDialogResult({ canceled: true, filePaths: [] });
  assert.deepEqual(await app.handlers.get('playlists:import')({ sender: window.webContents }, playlist.id), { files: [], errors: [] });
});

test('an import requested after shutdown is refused before the picker opens', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const playlist = await app.handlers.get('playlists:create')({ sender: window.webContents }, 'Вечернее');
  // Отменённый диалог без guard вернул бы пустой успешный импорт.
  app.setOpenDialogResult({ canceled: true, filePaths: [] });
  app.electron.app.emit('before-quit', { preventDefault() {} });

  const picked = await app.handlers.get('playlists:import')({ sender: window.webContents }, playlist.id);
  assert.deepEqual(picked, { files: [], errors: ['Приложение закрывается.'] });

  const dropped = await app.handlers.get('playlists:import-dropped')({ sender: window.webContents }, playlist.id, []);
  assert.deepEqual(dropped, { files: [], errors: ['Приложение закрывается.'] });
});

test('a dropped import validates each path and keeps a missing playlist honest', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const playlist = await app.handlers.get('playlists:create')({ sender: window.webContents }, 'Вечернее');
  const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-dropped-'));

  const notAnArray = await app.handlers.get('playlists:import-dropped')({ sender: window.webContents }, playlist.id, 'nope');
  assert.deepEqual(notAnArray, { files: [], errors: ['Не удалось прочитать перетаскиваемые файлы.'] });

  // Чужой плейлист — отказ до любой обработки: импорт адресован.
  const missingPlaylist = await app.handlers.get('playlists:import-dropped')({ sender: window.webContents }, 'ghost-playlist', []);
  assert.deepEqual(missingPlaylist.files, []);
  assert.match(missingPlaylist.errors.join(' '), /плейлист/i);

  const good = path.join(sourceDirectory, 'good.wav');
  fs.writeFileSync(good, 'audio');
  const mixed = await app.handlers.get('playlists:import-dropped')(
    { sender: window.webContents },
    playlist.id,
    [good, path.join(sourceDirectory, 'moved-away.mp3'), path.join(sourceDirectory, 'note.txt')]
  );
  assert.equal(mixed.files.length, 1, 'the good file still imports');
  assert.equal(mixed.errors.length, 2, 'each bad path is reported separately');
  assert.match(mixed.errors.join(' '), /неподдерживаемый формат/);
  assert.match(mixed.errors.join(' '), /недоступен|перемещен/);
});

test('browser capture promises a retry only when the domain scheduled one', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const audioDomain = require(path.join(root, 'src', 'domains', 'audio-capture.js'));
  const manager = audioDomain.getCaptureManager();
  // Домен проверяет sources/pendingSources как Set: мок менеджера отдаёт массив.
  Object.defineProperty(manager, 'sources', { get: () => new Set(), configurable: true });
  manager.pendingSources = new Set();

  // Неизвестная вкладка: привязки нет, домен ничего не запланировал —
  // честный отказ без обещания восстановления.
  const unknown = await app.handlers.get('audio-capture:start-browser')({ sender: window.webContents }, 4242, 1);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.retrying, false, 'no binding exists, so no reconnect is promised');
  assert.match(unknown.message, /не найдена|недоступна/i);

  app.setFromIdResult({
    id: 43,
    isDestroyed: () => false,
    isCurrentlyAudible: () => false,
    on() {}, once() {}, removeListener() {}
  });
  // Известная вкладка, но источник не поднялся: привязка уже зарегистрирована,
  // домен запланировал повтор — тогда retrying честный.
  manager.addSource = () => Promise.reject(new Error('track gone'));
  const failing = await app.handlers.get('audio-capture:start-browser')({ sender: window.webContents }, 43, 0.5);
  assert.equal(failing.ok, false);
  assert.equal(failing.retrying, true, 'the domain owns the retry');
  assert.match(failing.message, /восстанавливается/i);

  // Снимаем привязку, чтобы запланированный таймер не держал процесс suites.
  assert.deepEqual(await app.handlers.get('audio-capture:stop-browser')({ sender: window.webContents }, 43), { ok: true });

  // Рабочий старт по известной вкладке.
  manager.addSource = () => Promise.resolve();
  const known = await app.handlers.get('audio-capture:start-browser')({ sender: window.webContents }, 43, 0.5);
  assert.equal(known.ok, true);

  app.setFromIdResult(null);
  assert.deepEqual(await app.handlers.get('audio-capture:stop-browser')({ sender: window.webContents }, 43), { ok: true });
  assert.deepEqual(await app.handlers.get('audio-capture:set-browser-volume')({ sender: window.webContents }, 0.7), { ok: true });
});

test('the audio domain receives the shutdown guard from main.js', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const audioDomain = require(path.join(root, 'src', 'domains', 'audio-capture.js'));
  const contents = {
    id: 43,
    isDestroyed: () => false,
    isCurrentlyAudible: () => false,
    on() {}, once() {}, removeListener() {}
  };
  app.setFromIdResult(contents);

  // До закрытия домен стартует захват по известной вкладке.
  await audioDomain.startBrowserAudioCapture(43, 1);
  assert.deepEqual(await app.handlers.get('audio-capture:stop-browser')({ sender: window.webContents }, 43), { ok: true });

  app.electron.app.emit('before-quit', { preventDefault() {} });

  // Без audioDomain.setShutdownGuard в main.js эта проверка была бы no-op и
  // вызов прошёл бы дальше без ошибки.
  assert.throws(() => audioDomain.startBrowserAudioCapture(43, 1), /Приложение закрывается/);

  // IPC-обработчик отвечает applicationClosing и не обещает восстановление.
  const result = await app.handlers.get('audio-capture:start-browser')({ sender: window.webContents }, 43, 1);
  assert.deepEqual(result, { ok: false, retrying: false, code: 'applicationClosing', message: 'Приложение закрывается.' });
});

test('ytdlp download reports the missing profile component', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  await assert.rejects(
    app.handlers.get('ytdlp:download')({ sender: window.webContents }, 'https://example.com/video.mp4'),
    /Не найден yt-dlp/
  );
});

test('update state and check work without touching the network', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);

  const state = await app.handlers.get('updates:state')({ sender: window.webContents });
  assert.equal(state.app.version, '1.0.0');
  assert.equal(state.app.packaged, false);
  assert.deepEqual(Object.keys(state.components), ['ytDlp', 'ffmpeg']);

  // Прогон наборов выставляет HDAB_DISABLE_COMPONENT_UPDATES=1: ручная
  // проверка не должна уходить в сеть, а отвечать текущим состоянием.
  const checked = await app.handlers.get('updates:check')({ sender: window.webContents });
  assert.deepEqual(Object.keys(checked.results), ['ytDlp', 'ffmpeg']);
  assert.equal(checked.components.ytDlp.source, 'missing');
});

test('local-audio:playing delegates only from the application window', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  const listeners = app.listeners.get('local-audio:playing') || [];
  assert.equal(listeners.length, 1, 'exactly one listener');

  listeners[0]({ sender: { id: 'foreign' } }, true);
  assert.deepEqual(app.delegatedLocalAudio, [], 'a foreign sender is ignored silently');

  listeners[0]({ sender: window.webContents }, true);
  listeners[0]({ sender: window.webContents }, false);
  assert.deepEqual(app.delegatedLocalAudio, [true, false]);
});

test('discord:disconnect always resolves ok', async () => {
  const app = loadApplication();
  const window = await settleStartup(app);
  assert.deepEqual(await app.handlers.get('discord:disconnect')({ sender: window.webContents }), { ok: true });
});