// AudioCaptureManager — main-процессная половина микшера: машина состояний
// источников (pending/sources/desired), IPC-ручки capture-окна, рестарт
// окна после сбоя с восстановлением источников и реконнект вкладок. Модуль
// грузится настоящий, с моком Electron и фейковым ws-сервером.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const modulePath = path.join(root, 'src', 'domains', 'audio-capture.js');
// Домен захвата разложен на подмодули: каждый тест должен получить свежие
// экземпляры ВСЕХ модулей домена (состояние — мутабельное и живёт в
// capture-state.js), иначе моки и флаги протекают между тестами.
const domainModules = [
  'audio-capture.js',
  'capture-state.js',
  'capture-manager.js',
  'capture-bindings.js',
  'capture-idle.js'
].map(name => path.join(root, 'src', 'domains', name));

// --- Управляемые часы: интересуют только задержки самого менеджера ---
const REAL_DELAYS = new Set([350, 700, 1400, 2800, 5600, 11200, 22400, 500, 1000, 2000, 5000, 10000, 20000, 30000]);
const timers = new Map();
let timerSeq = 0;
const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
global.setTimeout = function (callback, delay, ...args) {
  if (REAL_DELAYS.has(delay)) {
    timers.set(++timerSeq, { callback, delay });
    return timerSeq;
  }
  return realSetTimeout(callback, delay, ...args);
};
global.clearTimeout = function (id) {
  if (typeof id === 'number' && timers.has(id)) { timers.delete(id); return; }
  return realClearTimeout(id);
};
function fireTimers(delay) {
  for (const [id, timer] of [...timers.entries()]) {
    if (timer.delay !== delay) continue;
    timers.delete(id);
    timer.callback();
  }
}
function resetTimers() { timers.clear(); }
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

class FakeWebContents extends EventEmitter {
  constructor(id, { audible = false } = {}) {
    super();
    this.id = id;
    this.audible = audible;
    this.destroyed = false;
    this.sent = [];
  }
  isDestroyed() { return this.destroyed; }
  isCurrentlyAudible() { return this.audible; }
  send(channel, ...args) { this.sent.push({ channel, args }); }
  getMediaSourceId() { return `media-source-${this.id}`; }
}

// --- Свежий экземпляр модуля с собственными моками на каждый тест ---
function loadDomain() {
  const ipcChannels = new Map();
  const contentsById = new Map();
  const createdWindows = [];
  const frames = [];

  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new FakeWebContents(999);
      this.destroyed = false;
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    loadURL() { return Promise.resolve(); }
  }

  class FakeWsServer extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    address() { return { port: 54321, family: 'IPv4', address: '127.0.0.1' }; }
    close() { this.closed = true; }
  }

  const ipcMain = {
    on(channel, handler) {
      if (!ipcChannels.has(channel)) ipcChannels.set(channel, new Set());
      ipcChannels.get(channel).add(handler);
    },
    removeListener(channel, handler) { ipcChannels.get(channel)?.delete(handler); },
    handle() {}, removeHandler() {}
  };

  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') {
      return { BrowserWindow: FakeBrowserWindow, ipcMain, webContents: { fromId: id => contentsById.get(Number(id)) || null } };
    }
    if (request === 'ws') return { WebSocketServer: FakeWsServer };
    return originalLoad.call(this, request, ...rest);
  };
  for (const file of domainModules) delete require.cache[file];
  const domain = require(modulePath);
  Module._load = originalLoad;

  const emitCapture = (channel, sender, ...args) => {
    for (const handler of [...(ipcChannels.get(channel) || [])]) handler({ sender }, ...args);
  };

  function bringUp(onFrame = frame => frames.push(frame)) {
    const manager = domain.createCaptureManager(onFrame);
    const captureWindow = createdWindows[0];
    manager.webSocketServer.emit('listening');
    captureWindow.webContents.emit('did-finish-load');
    emitCapture('capture:ready', captureWindow.webContents);
    return { manager, captureWindow };
  }

  const lastAddSourceRequest = window => {
    const message = [...window.webContents.sent].reverse().find(entry => entry.channel === 'capture:add-source');
    return message ? message.args[0] : null;
  };

  return {
    domain, ipcChannels, contentsById, createdWindows, frames,
    emitCapture, bringUp, lastAddSourceRequest,
    mainWindow: () => {
      const mainWindow = { isDestroyed: () => false, webContents: new FakeWebContents(1) };
      domain.setMainWindow(mainWindow);
      return mainWindow;
    },
    fakeSocket: () => {
      const socket = new EventEmitter();
      socket.readyState = 1;
      socket.close = () => { socket.readyState = 3; };
      socket.pingCount = 0;
      socket.ping = () => { socket.pingCount += 1; };
      socket.terminated = false;
      socket.terminate = () => { socket.terminated = true; socket.readyState = 3; socket.emit('close'); };
      return socket;
    }
  };
}

test.beforeEach(() => resetTimers());

test('addSource asks the capture renderer once and remembers the source as desired', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(42);
  h.contentsById.set(42, tab);

  manager.addSource(tab, 1.5);
  // addSource ждёт готовности окна: сообщение уходит после микротаска.
  await flush();
  assert.equal(manager.desiredSources.get(42).gain, 1, 'gain is clamped to 1');
  assert.equal(manager.pendingSources.has(42), true);

  const request = h.lastAddSourceRequest(captureWindow);
  assert.deepEqual(
    { id: request.id, mediaSourceId: request.mediaSourceId, gain: request.gain },
    { id: 42, mediaSourceId: 'media-source-42', gain: 1 }
  );
  assert.equal(typeof request.requestId, 'string');

  // Повторный запрос того же источника, пока первый в полёте, не дублируется:
  // у рендерера по-прежнему одно сообщение, в pendingSources одна запись.
  // Идентичность промисов через async-обёртку не проверяется: вторая попытка
  // присоединяется к первому запросу, а не создаёт свой.
  manager.addSource(tab, 1);
  await flush();
  assert.equal(manager.pendingSources.size, 1, 'the second call joins the first request');
  assert.equal(
    captureWindow.webContents.sent.filter(entry => entry.channel === 'capture:add-source').length,
    1
  );
});

test('source-started with the current request promotes the source', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(7);
  h.contentsById.set(7, tab);
  const started = manager.addSource(tab);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);

  h.emitCapture('capture:source-started', captureWindow.webContents, 7, request.requestId);
  await started;

  assert.equal(manager.sources.has(7), true);
  assert.equal(manager.sourceRequestIds.get(7), request.requestId);
  assert.equal(manager.pendingSources.has(7), false);
});

test('a stale request is refused and the renderer is told to remove it', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(8);
  h.contentsById.set(8, tab);
  // Устаревший ответ по смыслу ничего не резолвит: проверяем, что запрос
  // остаётся в полёте, поэтому await на промис здесь был бы ошибкой теста.
  const settled = { done: false };
  manager.addSource(tab).then(() => { settled.done = true; }, () => { settled.done = true; });
  await flush();

  h.emitCapture('capture:source-started', captureWindow.webContents, 8, 'stale-request-id');
  await flush();

  assert.equal(settled.done, false, 'a stale response must not resolve the request');
  assert.equal(manager.sources.has(8), false);
  const removal = captureWindow.webContents.sent.find(entry => entry.channel === 'capture:remove-source');
  assert.deepEqual(removal.args, [8, 'stale-request-id']);
});

test('a destroyed source is rejected before any request', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(9);
  tab.destroyed = true;

  await assert.rejects(manager.addSource(tab), /Источник аудио уже закрыт/);
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:add-source'),
    false,
    'a dead source must never reach the renderer'
  );
});

test('the ten-second timeout rejects and tells the renderer to remove the source', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(10);
  h.contentsById.set(10, tab);
  const pending = manager.addSource(tab);
  await flush();

  fireTimers(10000);
  await assert.rejects(pending, /10 секунд/);
  assert.equal(manager.pendingSources.has(10), false);

  const removal = captureWindow.webContents.sent.find(entry => entry.channel === 'capture:remove-source');
  assert.equal(removal.args[0], 10);
});

test('stopSource cancels the pending request and forgets the source', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(11);
  h.contentsById.set(11, tab);
  const pending = manager.addSource(tab);
  await flush();

  manager.stopSource(11);
  await assert.rejects(pending, /Захват аудио отменён/);
  assert.equal(manager.desiredSources.has(11), false);
  assert.equal(manager.pendingSources.has(11), false);
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:remove-source'),
    true
  );
});

test('stopSource with keepDesired keeps the source wanted for the resume', async () => {
  const h = loadDomain();
  const { manager } = h.bringUp();
  const tab = new FakeWebContents(12);
  h.contentsById.set(12, tab);
  const pending = manager.addSource(tab);
  await flush();

  manager.stopSource(12, { keepDesired: true });
  await pending;
  assert.equal(manager.desiredSources.has(12), true, 'the idle path remembers the source');
  assert.equal(manager.sources.has(12), false);
});

test('gain is pushed only to live sources', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(13);
  h.contentsById.set(13, tab);
  const started = manager.addSource(tab);
  await flush();
  h.emitCapture('capture:source-started', captureWindow.webContents, 13, h.lastAddSourceRequest(captureWindow).requestId);
  await started;

  manager.setGain(13, 0.25);
  const gainMessage = captureWindow.webContents.sent.find(entry => entry.channel === 'capture:set-source-gain');
  assert.deepEqual(gainMessage.args, [13, 0.25]);

  manager.stopSource(13, { keepDesired: true });
  captureWindow.webContents.sent.length = 0;
  manager.setGain(13, 0.5);
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:set-source-gain'),
    false,
    'a non-live source is only remembered'
  );
  assert.equal(manager.desiredSources.get(13).gain, 0.5);
});

test('a gain change while a source is pending applies when it starts', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(14);
  h.contentsById.set(14, tab);
  const pending = manager.addSource(tab, 1);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);

  // Повторный addSource во время ожидания обновляет желаемую громкость,
  // но новый кадр add-source уже не отправляется.
  manager.addSource(tab, 0.3).catch(() => {});
  assert.equal(manager.desiredSources.get(14).gain, 0.3);

  h.emitCapture('capture:source-started', captureWindow.webContents, 14, request.requestId);
  await pending;

  const gainMessages = captureWindow.webContents.sent
    .filter(entry => entry.channel === 'capture:set-source-gain')
    .map(entry => entry.args);
  assert.ok(gainMessages.length >= 1, 'the pending source receives a gain update');
  assert.ok(
    gainMessages.every(([id, gain]) => id === 14 && gain === 0.3),
    'every gain update carries the newest value'
  );
});

test('browser volume never reaches the local player capture source', async () => {
  const h = loadDomain();
  const main = h.mainWindow();
  const { manager, captureWindow } = h.bringUp();

  // Локальный плеер: источник главного окна, gain 1.
  const local = h.domain.attachLocalAudioCapture(main.webContents);
  await flush();
  const localRequest = [...captureWindow.webContents.sent].reverse()
    .find(entry => entry.channel === 'capture:add-source' && entry.args[0].id === 1);
  assert.ok(localRequest, 'the local player source is requested from the capture window');
  h.emitCapture('capture:source-started', captureWindow.webContents, 1, localRequest.args[0].requestId);
  await local;

  // Браузерная вкладка рядом с локальным источником.
  const tab = new FakeWebContents(44);
  h.contentsById.set(44, tab);
  const browser = h.domain.startBrowserAudioCapture(44, 0.9);
  await flush();
  const browserRequest = [...captureWindow.webContents.sent].reverse()
    .find(entry => entry.channel === 'capture:add-source' && entry.args[0].id === 44);
  h.emitCapture('capture:source-started', captureWindow.webContents, 44, browserRequest.args[0].requestId);
  await browser;

  captureWindow.webContents.sent.length = 0;
  h.domain.setBrowserAudioVolume(0.2);

  const gainMessages = captureWindow.webContents.sent
    .filter(entry => entry.channel === 'capture:set-source-gain')
    .map(entry => entry.args);
  assert.deepEqual(gainMessages, [[44, 0.2]], 'only browser sources follow the VOL slider');
  assert.equal(manager.desiredSources.get(1).gain, 1, 'the local player keeps unity gain');
  assert.equal(manager.desiredSources.get(44).gain, 0.2);
});

test('binary frames reach the sink and text frames are ignored', () => {
  const h = loadDomain();
  const { manager } = h.bringUp();
  const socket = h.fakeSocket();
  manager.webSocketServer.emit('connection', socket);

  const frame = Buffer.from([1, 2, 3, 4]);
  socket.emit('message', frame, true);
  assert.deepEqual(h.frames, [frame]);

  socket.emit('message', 'text', false);
  assert.equal(h.frames.length, 1, 'text frames are not audio');
});

test('a replaced capture socket cannot splice its late frames into the live stream', () => {
  const h = loadDomain();
  const { manager } = h.bringUp();
  const first = h.fakeSocket();
  manager.webSocketServer.emit('connection', first);
  const liveFrame = Buffer.from([1, 2, 3, 4]);
  first.emit('message', liveFrame, true);
  assert.deepEqual(h.frames, [liveFrame]);

  // Новое окно захвата переподключается: старый сокет закрывается, но кадр,
  // отправленный до завершения рукопожатия, не должен попасть в новый поток.
  const second = h.fakeSocket();
  manager.webSocketServer.emit('connection', second);
  assert.equal(first.readyState, 3, 'the replaced socket is closed');

  first.emit('message', Buffer.from([9, 9, 9, 9]), true);
  assert.deepEqual(h.frames, [liveFrame], 'a stale socket delivers no audio');

  const nextFrame = Buffer.from([5, 6, 7, 8]);
  second.emit('message', nextFrame, true);
  assert.deepEqual(h.frames, [liveFrame, nextFrame], 'the live socket still delivers frames');
});

test('source-ended releases the source and notifies the interface', async () => {
  const h = loadDomain();
  const mainWindow = h.mainWindow();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(2);
  h.contentsById.set(2, tab);
  const started = manager.addSource(tab);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);
  h.emitCapture('capture:source-started', captureWindow.webContents, 2, request.requestId);
  await started;

  h.emitCapture('capture:source-ended', captureWindow.webContents, 2, request.requestId);
  assert.equal(manager.sources.has(2), false);
  const notification = mainWindow.webContents.sent.find(entry => entry.channel === 'audio-capture:source-ended');
  assert.deepEqual(notification.args, [2]);

  // Событие с устаревшим requestId не должно ничего менять.
  h.emitCapture('capture:source-ended', captureWindow.webContents, 2, 'stale');
  assert.equal(mainWindow.webContents.sent.filter(entry => entry.channel === 'audio-capture:source-ended').length, 1);
});

test('a restored source tells the interface it is back', async () => {
  const h = loadDomain();
  const mainWindow = h.mainWindow();
  const { captureWindow } = h.bringUp();
  const tab = new FakeWebContents(44);
  h.contentsById.set(44, tab);
  const started = h.domain.startBrowserAudioCapture(44, 0.5);
  await flush();

  const request = h.lastAddSourceRequest(captureWindow);
  h.emitCapture('capture:source-started', captureWindow.webContents, 44, request.requestId);
  await started;

  const restored = mainWindow.webContents.sent.find(entry => entry.channel === 'audio-capture:source-restored');
  assert.deepEqual(restored.args, [44], 'the interface learns the capture is back');
});

test('browser capture refuses a missing manager before registering the tab', () => {
  const h = loadDomain();
  h.contentsById.set(50, new FakeWebContents(50));
  assert.equal(h.domain.getCaptureManager(), null);
  assert.throws(
    () => h.domain.startBrowserAudioCapture(50, 1),
    /Захват звука ещё не готов/
  );
  assert.equal(h.domain.getBrowserAudioBindings().size, 0, 'a failed start leaves no binding behind');
});

test('browser capture refuses to start during shutdown', () => {
  const h = loadDomain();
  h.bringUp();
  h.contentsById.set(51, new FakeWebContents(51));
  h.domain.setShutdownGuard(() => true);
  assert.throws(
    () => h.domain.startBrowserAudioCapture(51, 1),
    /Приложение закрывается/
  );
  assert.equal(h.domain.getBrowserAudioBindings().size, 0, 'shutdown starts no capture binding');
});

test('a renderer crash restarts the window and restores the desired sources', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(14);
  h.contentsById.set(14, tab);
  const started = manager.addSource(tab);
  await flush();
  h.emitCapture('capture:source-started', captureWindow.webContents, 14, h.lastAddSourceRequest(captureWindow).requestId);
  await started;

  captureWindow.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(manager.sources.has(14), false, 'a dead window holds no sources');
  assert.equal(manager.desiredSources.has(14), true, 'but remembers what should sound');

  fireTimers(350);
  const revived = h.createdWindows[1];
  assert.ok(revived, 'a new capture window is created');
  revived.webContents.emit('did-finish-load');
  h.emitCapture('capture:ready', revived.webContents);
  await flush();

  const request = h.lastAddSourceRequest(revived);
  assert.equal(request.mediaSourceId, 'media-source-14', 'the source is re-requested on the new window');
  h.emitCapture('capture:source-started', revived.webContents, 14, request.requestId);
  await flush();
  assert.equal(manager.sources.has(14), true);
});

test('capture ipc from a foreign sender is ignored', async () => {
  const h = loadDomain();
  const manager = h.domain.createCaptureManager(() => {});
  const captureWindow = h.createdWindows[0];
  manager.webSocketServer.emit('listening');
  captureWindow.webContents.emit('did-finish-load');
  const foreign = { send() {} };

  // Окно ещё не доложило о готовности: посторонний отправитель не имеет права.
  h.emitCapture('capture:ready', foreign);
  assert.equal(manager.windowReady, false, 'only the capture window may report readiness');
  h.emitCapture('capture:source-started', foreign, 42, 'whatever');
  assert.equal(manager.sources.size, 0);

  // Настоящее capture-ready доходит.
  h.emitCapture('capture:ready', captureWindow.webContents);
  assert.equal(manager.windowReady, true);
});

test('destroy during a pending start rejects cleanly and detaches the window', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(15);
  h.contentsById.set(15, tab);
  // Закрытие между ожиданием готовности и обращением к окну: addSource обязан
  // отменить запрос понятной ошибкой, а не упасть TypeError на captureWindow.
  const pending = manager.addSource(tab);

  manager.destroy();
  await assert.rejects(pending, /Аудиосистема уже закрыта/);
  assert.equal(h.ipcChannels.get('capture:ready')?.size ?? 0, 0, 'ipc listeners are removed');
  assert.equal(captureWindow.destroyed, true);
  assert.equal(manager.webSocketServer.closed, true);
  assert.equal(manager.destroyed, true);
});

test('waitUntilReady rejects after the timeout with the capture hint', async () => {
  const h = loadDomain();
  const { manager } = h.bringUp();
  manager.windowReady = false; // окно создано, но не доложило о готовности
  const ready = manager.waitUntilReady(20_000);
  fireTimers(20000);
  await assert.rejects(ready, /capture\.html/);
});

test('a source waiting for the capture window does not start while audio is suspended', async () => {
  const h = loadDomain();
  const manager = h.domain.createCaptureManager(frame => h.frames.push(frame));
  const captureWindow = h.createdWindows[0];
  manager.webSocketServer.emit('listening');
  captureWindow.webContents.emit('did-finish-load');

  // Запрос пришёл, пока окно ещё не доложило о готовности: addSource висит на
  // waitUntilReady.
  const tab = new FakeWebContents(46);
  h.contentsById.set(46, tab);
  const adding = manager.addSource(tab);
  await flush();
  assert.equal(manager.desiredSources.has(46), true, 'the source is remembered while waiting');

  // Истекает простой: активных источников нет, releaseLiveSources ничего не
  // снимает, но захват уже должен быть выключен.
  const idle = h.domain.getIdleState();
  idle.suspended = true;
  manager.releaseLiveSources();
  captureWindow.webContents.sent.length = 0;

  h.emitCapture('capture:ready', captureWindow.webContents);
  await adding;
  await flush();

  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:add-source'),
    false,
    'no source starts during the idle window'
  );
  assert.equal(manager.desiredSources.has(46), true, 'the source is restored on resume instead');
});

test('a source error schedules the browser reconnect with backoff', async () => {
  const h = loadDomain();
  const { captureWindow } = h.bringUp();
  const tab = new FakeWebContents(43);
  h.contentsById.set(43, tab);
  const started = h.domain.startBrowserAudioCapture(43, 0.8);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);

  h.emitCapture('capture:source-error', captureWindow.webContents, 43, request.requestId, 'capture refused');
  await assert.rejects(started, /capture refused/);

  // Первый ретрай — база backoff (350 мс), без удвоения.
  fireTimers(350);
  await flush();
  const retry = [...captureWindow.webContents.sent].reverse().find(entry => entry.channel === 'capture:add-source');
  assert.equal(retry.args[0].gain, 0.8, 'the reconnect uses the browser gain');
});

test('websocket heartbeat restarts the window only after two lost pongs in a row', () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const socket = h.fakeSocket();
  manager.webSocketServer.emit('connection', socket);
  assert.equal(socket.isAlive, true, 'a fresh connection is alive');
  assert.equal(socket.missedPongs, 0);

  manager._heartbeatTick();
  assert.equal(socket.pingCount, 1, 'the tick pings the socket');
  assert.equal(socket.isAlive, false, 'the next tick expects a pong');

  socket.emit('pong');
  assert.equal(socket.isAlive, true, 'pong marks the socket alive again');
  assert.equal(socket.missedPongs, 0, 'pong resets the missed-pong counter');

  manager._heartbeatTick(); // ping уходит, isAlive снова false
  manager._heartbeatTick(); // первый пропущенный pong: повторный ping, рестарта нет
  assert.equal(socket.pingCount, 3, 'a missed pong is re-pinged');
  assert.equal(socket.missedPongs, 1);
  assert.equal(socket.terminated, false, 'one missed pong must not terminate the socket (main-process jank is not a half-open socket)');
  assert.equal(captureWindow.destroyed, false, 'one missed pong must not restart the window');

  manager._heartbeatTick(); // второй пропущенный pong подряд: half-open сокет
  assert.equal(socket.terminated, true, 'two missed pongs in a row terminate the half-open socket');
  assert.equal(captureWindow.destroyed, true, 'the capture window is torn down');
  assert.ok([...timers.values()].some(timer => timer.delay === 350),
    'a restart is scheduled with the base backoff');
});

test('addSource after the capture window vanished rejects with the clean closed error', async () => {
  const h = loadDomain();
  const { manager } = h.bringUp();
  const tab = new FakeWebContents(55);
  h.contentsById.set(55, tab);
  const pending = manager.addSource(tab, 1);
  // Окно упало сразу после того, как waitUntilReady уже резолвнулся: ссылка
  // на captureWindow обнулена, но менеджер жив — ниже не должно быть TypeError.
  manager.captureWindow = null;
  manager.windowReady = false;
  await assert.rejects(pending, /Аудиосистема уже закрыта/);
  assert.equal(manager.pendingSources.size, 0, 'no pending request is left behind');
});

test('capture window restart backoff grows from 350 ms up to the 30 s ceiling', () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const delays = () => [...timers.values()].map(timer => timer.delay);

  captureWindow.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(delays(), [350], 'the first restart is quick');

  fireTimers(350);
  h.createdWindows[1].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(delays(), [700]);

  fireTimers(700);
  h.createdWindows[2].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(delays(), [1400]);

  // Потолок: при персистентном сбое окно не дёргается чаще, чем раз в 30 с.
  manager.restartAttempts = 10;
  fireTimers(1400);
  h.createdWindows[3].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(delays(), [30000], 'the backoff is capped at 30 s');
});

test('ensureCaptureManager reuses a live manager and recreates it after destroy', () => {
  const h = loadDomain();
  const onFrame = () => {};
  const first = h.domain.ensureCaptureManager(onFrame);
  assert.equal(h.domain.ensureCaptureManager(onFrame), first, 'a live manager is reused as is');
  assert.equal(h.domain.getCaptureManager(), first);
  first.destroy();
  assert.equal(first.destroyed, true);
  const second = h.domain.ensureCaptureManager(onFrame);
  assert.notEqual(second, first, 'a destroyed manager is replaced (darwin re-activate)');
  assert.equal(second.destroyed, false);
  assert.equal(h.domain.getCaptureManager(), second);
  second.destroy();
});

test('a close during window warm-up cancels the late source', async () => {
  const h = loadDomain();
  // Окно ещё не готово: addSource ждёт capture:ready и ничего не отправляет.
  const manager = h.domain.createCaptureManager(() => {});
  const captureWindow = h.createdWindows[0];
  const tab = new FakeWebContents(40);
  h.contentsById.set(40, tab);

  const pending = manager.addSource(tab);
  await flush();
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:add-source'),
    false,
    'nothing is sent before the capture window is ready'
  );

  // Вкладку закрывают именно в этом окне: stopSource удаляет desired, но
  // отменить addSource, который ещё не дошёл до pendingSources, не может.
  manager.stopSource(40);

  // Окно становится готовым уже после закрытия вкладки.
  manager.webSocketServer.emit('listening');
  captureWindow.webContents.emit('did-finish-load');
  h.emitCapture('capture:ready', captureWindow.webContents);
  await pending;
  await flush();

  assert.equal(manager.desiredSources.has(40), false);
  assert.equal(manager.pendingSources.has(40), false);
  assert.equal(manager.sources.has(40), false);
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:add-source'),
    false,
    'a closed tab must never reach the capture renderer'
  );
});

test('a source started after it was closed is removed immediately', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(41);
  h.contentsById.set(41, tab);
  const pending = manager.addSource(tab);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);

  // Вкладку закрыли между отправкой add-source и ответом capture-окна.
  manager.stopSource(41);
  await assert.rejects(pending, /Захват аудио отменён/);
  captureWindow.webContents.sent.length = 0;

  // Поздний ответ не должен оживить источник: менеджер обязан снять его.
  h.emitCapture('capture:source-started', captureWindow.webContents, 41, request.requestId);
  await flush();

  assert.equal(manager.sources.has(41), false);
  assert.equal(manager.desiredSources.has(41), false);
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:remove-source'),
    true,
    'the late source is rejected with a removal'
  );
});

test('a local capture retry re-requests the player only while playback continues', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const mainWindow = h.mainWindow();

  h.domain.handleLocalAudioPlaying(true);
  await flush();
  const first = h.lastAddSourceRequest(captureWindow);
  assert.equal(first?.id, 1, 'the local player capture starts on playback');

  // Capture renderer reports an error: the pending start rejects and a retry is armed.
  h.emitCapture('capture:source-error', captureWindow.webContents, 1, first.requestId, 'capture refused');
  await flush();
  assert.equal(manager.pendingSources.size, 0, 'the failed start is cleared');

  // Playback stops before the timer fires. A page reload resets the flag through
  // stopLocalPlayback(), which does not touch the retry timer: the timer itself
  // must re-check that the player is still playing.
  h.domain.stopLocalPlayback(mainWindow.webContents);
  captureWindow.webContents.sent.length = 0;
  fireTimers(350);
  await flush();
  assert.equal(
    captureWindow.webContents.sent.some(entry => entry.channel === 'capture:add-source'),
    false,
    'a stopped player is not captured again'
  );
  assert.equal(manager.pendingSources.size, 0, 'no orphan request is left behind');

  // The next playback session starts a fresh request immediately.
  h.domain.handleLocalAudioPlaying(true);
  await flush();
  assert.equal(h.lastAddSourceRequest(captureWindow)?.id, 1, 'the next play re-requests the player');
});

test('a pause cancels the pending local capture retry and resets its backoff', async () => {
  const h = loadDomain();
  const { captureWindow } = h.bringUp();
  h.mainWindow();

  h.domain.handleLocalAudioPlaying(true);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);
  h.emitCapture('capture:source-error', captureWindow.webContents, 1, request.requestId, 'capture refused');
  await flush();
  const armed = () => [...timers.values()].some(timer => timer.delay === 350);
  assert.equal(armed(), true, 'a retry is armed after the capture error');

  h.domain.handleLocalAudioPlaying(false);
  assert.equal(armed(), false, 'pause clears the retry timer');
  assert.equal(h.domain.getIdleState().localPlaying, false);
});

test('a replaced capture window cannot initialize twice or report the new window ready', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const initCount = contents => contents.sent.filter(entry => entry.channel === 'capture:init').length;
  assert.equal(initCount(captureWindow.webContents), 1, 'init is sent once the server and page are ready');

  // A repeated did-finish-load in the same window (reload) must not re-init.
  captureWindow.webContents.emit('did-finish-load');
  assert.equal(initCount(captureWindow.webContents), 1, 'capture:init is sent once per window');

  // Crash → the replacement window starts uninitialized.
  captureWindow.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  fireTimers(350);
  const revived = h.createdWindows[1];
  assert.ok(revived, 'a replacement window is created');

  // A late readiness from the dead renderer must not mark the new manager ready.
  h.emitCapture('capture:ready', captureWindow.webContents);
  assert.equal(manager.windowReady, false, 'the dead window cannot report readiness for its replacement');

  revived.webContents.emit('did-finish-load');
  assert.equal(initCount(revived.webContents), 1, 'the replacement window is initialized exactly once');
  h.emitCapture('capture:ready', revived.webContents);
  assert.equal(manager.windowReady, true, 'the replacement window reports readiness');
});

test('the frame freshness watchdog restarts only a stalled capture window', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const socket = h.fakeSocket();
  manager.webSocketServer.emit('connection', socket);
  assert.ok(manager.lastFrameAt > 0, 'a fresh connection stamps the frame clock');

  // Источников нет: тишина в кадрах — законное состояние.
  manager.lastFrameAt = Date.now() - 10_001;
  manager._frameFreshnessTick();
  assert.equal(captureWindow.destroyed, false, 'with no sources, stalled frames mean nothing');

  const tab = new FakeWebContents(60);
  h.contentsById.set(60, tab);
  const started = manager.addSource(tab);
  await flush();
  h.emitCapture('capture:source-started', captureWindow.webContents, 60, h.lastAddSourceRequest(captureWindow).requestId);
  await started;
  assert.equal(manager.sources.has(60), true);

  // Кадры идут: часы кадров обновляются, watchdog молчит.
  socket.emit('message', Buffer.from([1, 2, 3, 4]), true);
  assert.equal(h.frames.length, 1);
  manager.lastFrameAt = Date.now();
  manager._frameFreshnessTick();
  assert.equal(captureWindow.destroyed, false, 'flowing frames must not restart the window');

  // Штатный простой: кадры остановлены намеренно, рестарт не нужен.
  const idle = h.domain.getIdleState();
  idle.suspended = true;
  manager.lastFrameAt = Date.now() - 10_001;
  manager._frameFreshnessTick();
  assert.equal(captureWindow.destroyed, false, 'idle suspend stops the frames on purpose');

  // Тишина дольше порога при живом сокете и активных источниках: окно
  // перезапускается штатным путём с базовым backoff.
  idle.suspended = false;
  manager.lastFrameAt = Date.now() - 10_001;
  manager._frameFreshnessTick();
  assert.equal(captureWindow.destroyed, true, 'stalled frames restart the capture renderer');
  assert.equal(socket.readyState, 3, 'the stalled socket is closed');
  assert.ok([...timers.values()].some(timer => timer.delay === 350), 'a restart is scheduled with the base backoff');
  assert.equal(manager.sources.size, 0, 'the failed window holds no sources');
  assert.equal(manager.desiredSources.has(60), true, 'but the source stays desired for the restored window');
});

test('a persistently muted playing browser source is stopped and reconnected', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(61);
  h.contentsById.set(61, tab);
  const started = h.domain.startBrowserAudioCapture(61, 1);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);
  h.emitCapture('capture:source-started', captureWindow.webContents, 61, request.requestId);
  await started;
  tab.emit('media-started-playing');
  assert.equal(manager.sources.has(61), true);

  captureWindow.webContents.sent.length = 0;
  h.emitCapture('capture:source-muted', captureWindow.webContents, 61, request.requestId);
  assert.equal(manager.sources.has(61), false, 'the muted source is released');
  assert.equal(manager.desiredSources.has(61), true, 'it stays desired for the reconnect');

  // Посторонний отправитель и устаревший requestId не имеют доступа.
  h.emitCapture('capture:source-muted', { send() {} }, 61, request.requestId);
  h.emitCapture('capture:source-muted', captureWindow.webContents, 61, 'stale');
  assert.equal(manager.sources.has(61), false);

  // Реконнект — с backoff уже увеличенного счётчиком попыток (350 * 2^1).
  assert.ok([...timers.values()].some(timer => timer.delay === 700), 'the muted tab is re-captured after the backoff');
  fireTimers(700);
  await flush();
  const retry = [...captureWindow.webContents.sent].reverse().find(entry => entry.channel === 'capture:add-source');
  assert.equal(retry.args[0].id, 61, 'the muted tab is re-requested from the capture renderer');
});

test('a muted local capture source is re-acquired while the player plays', async () => {
  const h = loadDomain();
  h.mainWindow();
  const { manager, captureWindow } = h.bringUp();

  h.domain.handleLocalAudioPlaying(true);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);
  assert.equal(request?.id, 1);
  h.emitCapture('capture:source-started', captureWindow.webContents, 1, request.requestId);
  await flush();
  assert.equal(manager.sources.has(1), true);

  captureWindow.webContents.sent.length = 0;
  h.emitCapture('capture:source-muted', captureWindow.webContents, 1, request.requestId);
  assert.equal(manager.sources.has(1), false, 'the muted local source is released');
  assert.equal(manager.desiredSources.has(1), true);

  fireTimers(350);
  await flush();
  const retry = [...captureWindow.webContents.sent].reverse().find(entry => entry.channel === 'capture:add-source');
  assert.equal(retry?.args[0].id, 1, 'the muted local source is re-requested');
});

test('a muted source that is not playing changes nothing', async () => {
  const h = loadDomain();
  const { manager, captureWindow } = h.bringUp();
  const tab = new FakeWebContents(62);
  h.contentsById.set(62, tab);
  const started = manager.addSource(tab);
  await flush();
  const request = h.lastAddSourceRequest(captureWindow);
  h.emitCapture('capture:source-started', captureWindow.webContents, 62, request.requestId);
  await started;

  captureWindow.webContents.sent.length = 0;
  h.emitCapture('capture:source-muted', captureWindow.webContents, 62, request.requestId);
  assert.equal(manager.sources.has(62), true, 'a muted source without playback is left alone');
  assert.equal(manager.desiredSources.has(62), true);
  assert.equal([...timers.values()].length, 0, 'no reconnect is armed for a paused source');
});