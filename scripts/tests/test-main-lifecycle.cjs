const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const source = fs.readFileSync(path.join(__dirname, '../../src/main.js'), 'utf8');
// Окно, его guard и статусный слой живут в domains/app-window.js.
const windowSource = fs.readFileSync(path.join(__dirname, '../../src/domains/app-window.js'), 'utf8');
function block(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries: ${start}`);
  return source.slice(from, to);
}
function windowBlock(start, end) {
  const from = windowSource.indexOf(start);
  const to = windowSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in app-window: ${start}`);
  return windowSource.slice(from, to);
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function testSingleInstance() {
  for (const locked of [false, true]) {
    const app = new EventEmitter();
    let quits = 0;
    let lockRequests = 0;
    let initialized = 0;
    let readyCallback;
    app.commandLine = { appendSwitch() {} };
    app.requestSingleInstanceLock = () => { lockRequests++; return locked; };
    app.quit = () => { quits++; };
    app.whenReady = () => ({ then(callback) { readyCallback = callback; } });
    const context = vm.createContext({
      app, win: null,
      protocol: { handle() { initialized++; } },
      CAPTURE_SCHEME: 'capture',
      require: () => ({ session: { defaultSession: {
        setPermissionRequestHandler() {}, setPermissionCheckHandler() {}
      } } }),
      adoptLegacySafeStorageKey() {},
      initializeSettingsDatabase: async () => {},
      AudioCaptureManager: class { waitUntilReady() { return Promise.resolve(); } },
      onPcmFrame() {}, createWindow() {},
      getWindow() { return null; },
      // Домен загрузки видео получает окно для прогресса.
      mediaDownloadDomain: { setMainWindow() {}, setShutdownGuard() {} },
      componentUpdatesDomain: { setMainWindow() {}, setShutdownGuard() {}, initialize() {} },
      setPlayerHooks() {}, setAudioMainWindow() {}, setMediaMainWindow() {},
      pausePlayer() {}, resumePlayer() {}, warmUpOpusEncoder() {},
      createCaptureManager() { return { waitUntilReady: () => Promise.resolve() }; },
      dialog: { showErrorBox(...args) { assert.fail(args.join(' ')); } }
    });
    // Окончание среза: activate уехала в домен окна, следующий обработчик —
  // before-quit.
  vm.runInContext(
      block("app.commandLine.appendSwitch('autoplay-policy'", "app.on('before-quit'") +
      // second-instance живёт в домене окна: он работает с win.
      windowBlock("app.on('second-instance'", '// --- Экспорт ---'),
      context
    );
    assert.equal(lockRequests, 1);
    assert.equal(quits, locked ? 0 : 1);
    await readyCallback();
    assert.equal(initialized, locked ? 1 : 0, 'losing instance must not initialize even if ready resolves');
    app.emit('second-instance');
    context.win = { isDestroyed: () => true };
    app.emit('second-instance');
    for (const minimized of [false, true]) {
      const calls = [];
      context.win = {
        isDestroyed: () => false, isMinimized: () => minimized,
        restore: () => calls.push('restore'), show: () => calls.push('show'), focus: () => calls.push('focus')
      };
      app.emit('second-instance');
      assert.deepEqual(calls, minimized ? ['restore', 'show', 'focus'] : ['show', 'focus']);
    }
  }
}

function testWindowPlayback() {
  const stopped = [];
  const attached = [];
  const cleared = [];
  let idleChecks = 0;
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new EventEmitter();
      this.webContents.id = 42;
    }
    loadFile() { return Promise.resolve(); }
  }
  const context = vm.createContext({
    BrowserWindow, fs, path, __dirname: path.join(__dirname, '../../src'), win: null,
    idleAudioState: { localPlaying: true },
    localAudioCaptureRetryTimer: 123, localAudioCaptureRetryAttempts: 4,
    clearTimeout: id => cleared.push(id),
    captureManager: { stopSource: id => stopped.push(id) },
    scheduleAudioIdleCheck: () => { idleChecks++; },
    attachLocalAudioCapture: contents => attached.push(contents)
  });
  // Локальное воспроизведение и очистка источников уехали в аудио-домен:
  // createWindow зовёт их через доменный API.
  // Локальное воспроизведение и очистка источников уехали в аудио-домен:
  // createWindow зовёт их через доменный API.
  // Локальное воспроизведение и очистка источников уехали в аудио-домен:
  // createWindow зовёт их через доменный API.
  Object.assign(context, {
    setAudioMainWindow() {},
    setMediaMainWindow() {},
    stopLocalPlayback: c => stopped.push(c.id),
    scheduleAudioIdleCheck: () => { idleChecks++; },
    attachLocalAudioCapture: c => attached.push(c),
    resetAudioState() {}
  });
  // createWindow и его guard живут в домене окна.
  vm.runInContext(windowBlock('function createWindow() {', 'function sendDiscordStatus('), context);
  // Хелперы геометрии окна определены выше среза: в этом контексте они
  // не нужны, окно создаётся с размерами по умолчанию.
  context.readSavedWindowBounds = () => null;
  context.persistWindowBounds = () => {};
  context.createWindow();
  const contents = context.win.webContents;
  // Навигация, не являющаяся основной и не меняющей документ, плеер не трогает.
  for (const [inPlace, mainFrame] of [[false, false], [true, true], [true, false]]) {
    contents.emit('did-start-navigation', {}, 'file:///index.html', inPlace, mainFrame);
    assert.equal(stopped.length, 0, `navigation must not stop capture (inPlace=${inPlace}, mainFrame=${mainFrame})`);
    assert.equal(idleChecks, 0);
  }
  // Основная навигация и падение рендерера сбрасывают воспроизведение.
  for (const event of ['did-start-navigation', 'render-process-gone']) {
    idleChecks = 0;
    contents.emit(event, {}, 'file:///index.html', false, true);
    assert.equal(stopped.at(-1), contents.id, event);
    assert.equal(idleChecks, 1, event);
  }
  contents.emit('did-finish-load');
  contents.emit('did-finish-load');
  assert.deepEqual(attached, [contents, contents], 'capture must reattach on every reload');
}

async function testShutdown({ first, rejectSettings = false, networkTimeout = true }) {
  const settings = deferred();
  const ffmpeg = deferred();
  const discord = deferred();
  const timers = new Map();
  const app = new EventEmitter();
  const calls = [];
  let quits = 0;
  let prevented = 0;
  app.quit = () => { quits++; };
  const context = vm.createContext({
    app, shutdownStarted: false, shutdownComplete: false,
    cancelGatewayRecovery() {},
    settingsMutationQueue: settings.promise,
    settingsMutationPromise: () => settings.promise,
    stopActiveFfmpegProcesses: () => { calls.push('ffmpeg'); return ffmpeg.promise; },
    componentUpdatesDomain: { abortActiveOperations: () => { calls.push('components'); return Promise.resolve(true); } },
    stopActiveYtDlpProcesses: () => { calls.push('ytdlp'); return Promise.resolve(true); },
    disconnectDiscord: () => { calls.push('discord'); return discord.promise; },
    cancelAudioIdleTimer: () => calls.push('idle'),
    stopIdleWatchdog: () => calls.push('watchdog'),
    localAudioCaptureRetryTimer: 99,
    clearAllBrowserAudioBindings: () => calls.push('bindings'),
    captureManager: { destroy: () => calls.push('capture') },
    setTimeout: (callback, delay) => { timers.set(1, { callback, delay }); return 1; },
    clearTimeout: id => timers.delete(id)
  });
  // Очистка ресурсов захвата уехала в аудио-домен: before-quit зовёт его API.
  Object.assign(context, {
    cancelAudioIdleTimer: () => calls.push('idle'),
    stopIdleWatchdog: () => calls.push('watchdog'),
    localAudioCaptureRetryTimer: 99,
    clearAllBrowserAudioBindings: () => calls.push('bindings'),
    captureManager: { destroy: () => calls.push('capture') },
    resetAudioState() { calls.push('capture-reset'); }
  });
  // Очистка ресурсов захвата уехала в аудио-домен: before-quit зовёт его API.
  Object.assign(context, {
    settingsMutationQueue: settings.promise,
    stopActiveFfmpegProcesses: () => { calls.push('ffmpeg'); return ffmpeg.promise; },
    disconnectDiscord: () => { calls.push('discord'); return discord.promise; },
    resetAudioState() { calls.push('audio-reset'); },
    setTimeout: (callback, delay) => { timers.set(1, { callback, delay }); return 1; },
    clearTimeout: id => timers.delete(id)
  });
  // Окончание среза: local-audio:playing идёт сразу после before-quit. Раньше
  // здесь стоял ALLOWED_IMPORT_EXTENSIONS, но он уехал в domains/media-import.js.
  vm.runInContext(block("app.on('before-quit'", "ipcMain.on('local-audio:playing'"), context);
  const event = { preventDefault() { prevented++; } };
  app.emit('before-quit', event);
  app.emit('before-quit', event);
  assert.equal(prevented, 2);
  assert.deepEqual(calls, ['ffmpeg', 'components', 'ytdlp', 'audio-reset', 'discord'], 'reentrant quit must not duplicate cleanup');
  assert.equal(timers.get(1).delay, 3000);
  if (networkTimeout) timers.get(1).callback();
  else discord.resolve();
  await flush();
  assert.equal(timers.size, 0, 'network deadline is cleared');
  assert.equal(quits, 0, 'network completion must not bypass pending local cleanup');
  const settleSettings = () => rejectSettings ? settings.reject(new Error('commit failed')) : settings.resolve();
  if (first === 'settings') settleSettings();
  else ffmpeg.resolve();
  await flush();
  assert.equal(quits, 0, `${first} completion must still wait for the other local cleanup`);
  assert.equal(context.shutdownComplete, false);
  if (first === 'settings') ffmpeg.resolve();
  else settleSettings();
  await flush();
  assert.equal(quits, 1);
  assert.equal(context.shutdownComplete, true);
  app.emit('before-quit', event);
  assert.equal(prevented, 2, 'final quit must be allowed through');
}

async function testActivateRecreatesCaptureManager() {
  // На darwin закрытое окно не завершает приложение: при следующем activate
  // менеджер захвата обязан подняться заново (resetAudioState при закрытии окна
  // его уничтожил), иначе любой захват падал бы с «Захват звука ещё не готов».
  for (const [platform, lock, expected] of [
    ['darwin', true, true],
    ['win32', true, false],
    ['linux', true, false],
    ['darwin', false, false]
  ]) {
    const app = new EventEmitter();
    const calls = [];
    const onPcmFrame = function onPcmFrame() {};
    const manager = { waitUntilReady() { calls.push('ready'); return Promise.resolve(); } };
    const context = vm.createContext({
      app,
      process: { platform },
      hasSingleInstanceLock: lock,
      onPcmFrame,
      ensureCaptureManager(frame) { calls.push(frame); return manager; },
      console: { error() {} }
    });
    vm.runInContext(block("app.on('activate'", "app.on('before-quit'"), context);
    app.emit('activate');
    await flush();
    assert.equal(calls.includes(onPcmFrame), expected, `ensureCaptureManager call on ${platform} (lock=${lock})`);
    assert.equal(calls.includes('ready'), expected, `waitUntilReady on ${platform} (lock=${lock})`);
  }
}

(async () => {
  await testSingleInstance();
  testWindowPlayback();
  await testShutdown({ first: 'settings' });
  await testShutdown({ first: 'ffmpeg' });
  await testShutdown({ first: 'ffmpeg', rejectSettings: true, networkTimeout: false });
  await testActivateRecreatesCaptureManager();
  console.log('main lifecycle regression tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
