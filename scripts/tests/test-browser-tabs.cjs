// Вкладки встроенного браузера — ядро микшера: создание, переключение,
// закрытие, порядок вкладок, индикатор звука и статусы захвата. Модуль
// renderer-browser.js исполняется с фейковым DOM и window.hdab; i18n настоящий.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
const browserSource = fs.readFileSync(path.join(root, 'src/renderer-browser.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(root, 'src/i18n.js'), 'utf8');
// Чистые помощники renderer вынесены: подключаем их тем же способом, что и
// index.html, чтобы песочница видела те же имена, что и рабочая страница.
const coreSource = fs.readFileSync(path.join(root, 'src/renderer-core.js'), 'utf8');

// Нарезка исходника с проверкой границ: переименованный маркер роняет тест,
// а не оставляет пустой срез, который исполняется вхолостую.
function block(start, end) {
  const from = rendererSource.indexOf(start);
  const to = rendererSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in renderer: ${start}`);
  return rendererSource.slice(from, to);
}

function harness() {
  // --- Фейковый DOM: ровно тот API, которого касается код вкладок ---
  class FakeElement {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.parent = null;
      this.attributes = {};
      this.dataset = {};
      this.classes = new Set();
      this.listeners = new Map();
      this.textContent = '';
      this.title = '';
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.draggable = false;
      this.style = {};
      this.rect = { top: 0, height: 40, left: 0, width: 200 };
      this.webContentsId = tag === 'webview' ? 700 + nextWebContentsId++ : null;
      this.canGoBackValue = false;
    }
    set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classes].join(' '); }
    get classList() {
      const classes = this.classes;
      return {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        toggle: (name, force) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains: name => classes.has(name)
      };
    }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    append(...kids) { kids.forEach(kid => this.appendChild(kid)); }
    insertBefore(node, reference) {
      // Настоящий insertBefore переносит узел: без удаления со старого места
      // повторная вставка дублировала бы его в списке.
      const existing = this.children.indexOf(node);
      if (existing >= 0) this.children.splice(existing, 1);
      node.parent = this;
      const at = reference ? this.children.indexOf(reference) : -1;
      if (at >= 0) this.children.splice(at, 0, node); else this.children.push(node);
      return node;
    }
    remove() {
      if (this.parent) {
        const at = this.parent.children.indexOf(this);
        if (at >= 0) this.parent.children.splice(at, 1);
        this.parent = null;
      }
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    emit(type, event = {}) {
      for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
    }
    insertAdjacentHTML() {}
    getBoundingClientRect() { return this.rect; }
    contains(node) { return node === this || this.children.includes(node); }
    getWebContentsId() { return this.webContentsId; }
    canGoBack() { return this.canGoBackValue; }
    focus() {}
    select() {}
    // webview.executeJavaScript: фиксируем инъекции, чтобы проверять скрипт
    // авто-закрытия диалога паузы YouTube.
    executeJavaScript(code) {
      this.executedScripts = this.executedScripts || [];
      this.executedScripts.push(String(code));
      return Promise.resolve();
    }
  }

  let nextWebContentsId = 0;
  const elementsById = new Map();
  const element = id => {
    if (!elementsById.has(id)) elementsById.set(id, new FakeElement('div'));
    return elementsById.get(id);
  };
  // Список вкладок изначально содержит кнопку «Новая вкладка»: новые вкладки
  // встают именно перед ней.
  element('browser-tabs').appendChild(element('new-browser-tab'));
  const navItems = [new FakeElement('button'), new FakeElement('button')];
  const documentStub = {
    activeElement: null,
    documentElement: {
      lang: 'ru',
      style: {
        values: {},
        setProperty(name, value) { this.values[name] = value; }
      }
    },
    getElementById: element,
    createElement: tag => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: selector => (selector === '.nav' ? navItems : [])
  };

  // --- Мост window.hdab: фиксируем обращения к захвату ---
  const captureIpc = { start: [], stop: [], volume: [] };
  const savedMusic = [];
  const savedBrowser = [];
  const sourceCallbacks = { ended: [], restored: [] };
  const navigations = [];
  let nextCaptureResult = () => Promise.resolve({ ok: true, message: 'capture-active' });
  const hdab = {
    startBrowserAudioCapture: (id, gain) => {
      captureIpc.start.push({ id, gain });
      return nextCaptureResult();
    },
    stopBrowserAudioCapture: id => { captureIpc.stop.push(id); return Promise.resolve({ ok: true }); },
    setBrowserAudioVolume: value => { captureIpc.volume.push(value); return Promise.resolve({ ok: true }); },
    saveMusicVolume: value => { savedMusic.push(value); return Promise.resolve({ musicVolume: value }); },
    saveBrowserVolume: value => { savedBrowser.push(value); return Promise.resolve({ browserVolume: value }); },
    loadAudioVolume: () => Promise.resolve({ musicVolume: 1, browserVolume: 1 }),
    onCaptureSourceEnded: callback => sourceCallbacks.ended.push(callback),
    onCaptureSourceRestored: callback => sourceCallbacks.restored.push(callback),
    onImportProgress() {}, onDiscordStatus() {}, onYtDlpProgress() {}, onUpdateStatus() {}
  };

  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    window: { hdab },
    document: documentStub,
    console: { error() {}, warn() {}, info() {}, log() {} },
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => { timers.set(++nextTimer, { callback, delay, interval: true }); return nextTimer; },
    clearInterval: id => timers.delete(id),
    Date,
    setDiscordConnectionMode() {},
    navigateToTab: () => navigations.push('browser'),
    playerBar: new FakeElement('div')
  });

  // Настоящий i18n: подписи вкладок и статусы захвата проверяются как в UI.
  vm.runInContext(i18nSource, context);
  // Настоящее ядро: форматирование, экранирование, громкость и тема.
  vm.runInContext(coreSource, context);
  vm.runInContext(`
    const {
      fmt, escapeHtml, toFileUrl, clampVolume, volumeAfterWheel, createVolumeSaver,
      THEME_DEFAULTS, THEME_DEFAULT_HIGHLIGHT_STRENGTH,
      themeColor, themeMix, themeAlpha, themeStrength, themeColorScheme
    } = globalThis.hdabRendererCore;
  `, context);
  vm.runInContext(`
    const i18n = window.hdabI18n;
    const t = (key, args) => i18n.t(key, args);
    let activeSection = 'local';
    // Кэши узлы, которые нарезанный код берёт из document при загрузке.
    const audio = { volume: 1 };
    const browserUrlInput = document.getElementById('browser-url');
    const browserBackButton = document.getElementById('browser-back');
    const browserViewFrame = document.getElementById('browser-view-frame');
    const browserEmptyState = document.getElementById('browser-empty');
    const browserTabsList = document.getElementById('browser-tabs');
    const newBrowserTabButton = document.getElementById('new-browser-tab');
    const browserAudioStatus = document.getElementById('browser-audio-status');
    // Ползунки громкости: привязка колеса берёт их из document так же, как
    // это делает renderer.js при загрузке.
    const musicVolumeControl = document.getElementById('music-volume');
    const browserVolumeControl = document.getElementById('browser-volume');
    // Громкость браузера живёт в состоянии движка; тесты меняют её напрямую.
    let browserVolume = 1;
  `, context);

  vm.runInContext(block('function applyMusicVolume(', 'async function loadAndApplySavedVolume('), context);
  vm.runInContext(browserSource, context);
  vm.runInContext(`
    const browser = hdabRendererBrowser.createBrowser({
      documentRef: document, bridge: window.hdab, t, i18n,
      browserUrlInput, browserBackButton, browserViewFrame, browserEmptyState,
      browserTabsList, newBrowserTabButton, browserAudioStatus,
      navigateToTab, updateNavHighlight: () => updateNavHighlight(), getBrowserVolume: () => browserVolume
    });
    browser.bindEvents();
    const browserTabs = browser.tabs;
    const createBrowserTab = browser.createTab;
    const activateBrowserTab = browser.activateTab;
    const selectBrowserTab = browser.selectTab;
    const closeBrowserTab = browser.closeTab;
    const reorderBrowserTabs = browser.reorderTabs;
    const updateBrowserEmptyState = browser.updateEmptyState;
  `, context);
  // Подсветка навигации (без неё закрытие и реордер неполны).
  vm.runInContext(block('function updateNavHighlight() {', 'function navigateToTab('), context);
  // Тема: applyTheme и его помощники, чтобы проверить, что смена палитры
  // доходит до всех производных токенов, а не только до семи базовых.
  vm.runInContext(block('function applyTheme(theme) {', 'async function loadAndApplySavedTheme('), context);
  // Реальные строки привязки колеса из renderer.js: проверяем именно то, что
  // подключено в интерфейсе, а не копию привязки внутри теста.
  const wheelBindings = rendererSource.split('\n')
    .filter(line => line.startsWith('attachVolumeWheel(document.getElementById('))
    .join('\n');
  assert.ok(
    wheelBindings.includes('music-volume-control') && wheelBindings.includes('browser-volume-control'),
    'Both volume groups must be wired for the mouse wheel.'
  );
  vm.runInContext(wheelBindings, context);
  vm.runInContext('globalThis.createBrowserTab = createBrowserTab; globalThis.updateNavHighlight = updateNavHighlight;', context);

  const run = code => vm.runInContext(code
    .replace(/\bactiveBrowserTabId\b/g, 'browser.activeTabId')
    .replace(/\bnextBrowserTabId\b/g, 'browser.nextTabId')
    .replace(/\bdraggedTabId\b/g, 'browser.draggedTabId')
    .replace(/\blastTabDropAt\b/g, 'browser.lastTabDropAt'), context);
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const firePendingTimers = () => {
    for (const [id, timer] of [...timers.entries()]) {
      timers.delete(id);
      timer.callback();
    }
  };

  return {
    captureIpc,
    savedMusic,
    savedBrowser,
    sourceCallbacks,
    navigations,
    hdab,
    timers,
    document: documentStub,
    element,
    navItems,
    createTab: url => run(`createBrowserTab(${JSON.stringify(url)})`),
    tabs: () => run('browserTabs'),
    // Массив из песочницы принадлежит другому realm: сравнивать его через
    // deepEqual нельзя, разворачиваем в массив этого файла.
    tabIds: () => [...run('browserTabs')].map(tab => tab.id),
    activeTabId: () => run('activeBrowserTabId'),
    nextTabId: () => run('nextBrowserTabId'),
    lastDropAt: () => run('lastTabDropAt'),
    setLastDropAt: value => run(`browser.setLastTabDropAt(${value})`),
    setCaptureResult: impl => { nextCaptureResult = impl; },
    themeStyle: () => documentStub.documentElement.style.values,
    themeColorScheme: () => documentStub.documentElement.style.colorScheme,
    run,
    flush,
    firePendingTimers,
    i18n: () => run('window.hdabI18n')
  };
}

const dragTransfer = () => ({
  effectAllowed: '',
  dropEffect: '',
  data: new Map(),
  setData(type, value) { this.data.set(type, value); },
  getData(type) { return this.data.get(type) || ''; }
});

test('the music volume moves the local player only', () => {
  const h = harness();
  h.run('setMusicVolume(0.25)');

  assert.equal(h.run('audio.volume'), 0.25);
  assert.deepEqual(h.captureIpc.volume, [], 'the music slider stays out of the mixer');
  assert.equal(h.element('music-volume-value').textContent, '25%');
});

test('the browser volume reaches the mixer without touching the local player', () => {
  const h = harness();
  h.run('setBrowserVolume(1)');
  h.run('setBrowserVolume(0.6)');

  assert.deepEqual(h.captureIpc.volume, [1, 0.6], 'the main process holds the browser value for future captures');
  assert.equal(h.run('audio.volume'), 1, 'the browser slider never moves the local player');
  assert.equal(h.run('browserVolume'), 0.6);
  assert.equal(h.element('browser-volume-value').textContent, '60%');
});

test('a non-numeric volume change is ignored entirely', () => {
  const h = harness();
  h.run('setMusicVolume("loud")');
  h.run('setBrowserVolume("loud")');
  assert.deepEqual(h.captureIpc.volume, [], 'a broken slider value must not reach the mixer');
  assert.equal(h.run('audio.volume'), 1, 'and must not move the local player');
});

test('the mouse wheel over the music group moves the volume by one percent per tick', () => {
  const h = harness();
  const control = h.element('music-volume');
  const container = h.element('music-volume-control');
  control.value = '0.5';
  let prevented = 0;
  const wheel = deltaY => container.emit('wheel', { deltaY, preventDefault: () => { prevented += 1; } });

  wheel(-1);
  assert.equal(control.value, 0.51, 'a wheel up adds exactly one percent');
  assert.equal(h.run('audio.volume'), 0.51);
  assert.equal(h.element('music-volume-value').textContent, '51%');

  wheel(1);
  assert.equal(control.value, 0.5, 'a wheel down removes exactly one percent');
  assert.equal(prevented, 2, 'the page must not scroll while the volume changes');
});

test('the mouse wheel never pushes the volume outside 0..100%', () => {
  const h = harness();
  const control = h.element('music-volume');
  const container = h.element('music-volume-control');
  const wheel = deltaY => container.emit('wheel', { deltaY, preventDefault() {} });

  control.value = '1';
  wheel(-1);
  assert.equal(control.value, 1, '100% stays 100%');

  control.value = '0';
  wheel(1);
  assert.equal(control.value, 0, '0% stays 0%');

  control.value = '0.5';
  wheel(0);
  assert.equal(control.value, '0.5', 'a zero delta changes nothing');
});

test('the mouse wheel over the browser group changes only the mixer volume', () => {
  const h = harness();
  const control = h.element('browser-volume');
  control.value = '0.4';
  h.element('browser-volume-control').emit('wheel', { deltaY: -1, preventDefault() {} });

  assert.equal(control.value, 0.41);
  assert.equal(h.run('browserVolume'), 0.41);
  assert.equal(h.element('browser-volume-value').textContent, '41%');
  assert.deepEqual(h.captureIpc.volume, [0.41], 'the mixer receives the wheel result');
  assert.equal(h.run('audio.volume'), 1, 'the local player is untouched');
});

test('volume persistence waits for the last slider value', async () => {
  const h = harness();
  h.run('setMusicVolume(0.2)');
  h.run('setMusicVolume(0.4)');
  h.run('setBrowserVolume(0.3)');
  h.run('setBrowserVolume(0.7)');

  assert.equal(h.run('audio.volume'), 0.4, 'the player follows the slider immediately');
  assert.equal(h.run('browserVolume'), 0.7, 'the mixer follows the slider immediately');
  assert.deepEqual(h.savedMusic, [], 'no database write before the debounce elapses');
  assert.deepEqual(h.savedBrowser, [], 'no database write before the debounce elapses');

  h.firePendingTimers();
  await h.flush();
  assert.deepEqual(h.savedMusic, [0.4], 'only the newest music value is written');
  assert.deepEqual(h.savedBrowser, [0.7], 'only the newest browser value is written');
});

test('flushing volume saves writes the pending value at once', async () => {
  const h = harness();
  h.run('setMusicVolume(0.25)');
  h.run('setBrowserVolume(0.75)');

  h.run('flushPendingVolumeSaves()');
  await h.flush();
  assert.deepEqual(h.savedMusic, [0.25]);
  assert.deepEqual(h.savedBrowser, [0.75]);

  h.firePendingTimers();
  await h.flush();
  assert.deepEqual(h.savedMusic, [0.25], 'the cleared timer must not write a second time');
  assert.deepEqual(h.savedBrowser, [0.75], 'the cleared timer must not write a second time');
});

test('volume save flushes are wired to release and window hiding', () => {
  for (const binding of [
    "musicVolumeControl.addEventListener('change', flushPendingVolumeSaves)",
    "browserVolumeControl.addEventListener('change', flushPendingVolumeSaves)",
    "window.addEventListener('pagehide', flushPendingVolumeSaves)",
    "window.addEventListener('beforeunload', flushPendingVolumeSaves)"
  ]) {
    assert.ok(rendererSource.includes(binding), `missing volume flush binding: ${binding}`);
  }
});

test('a new tab builds its webview, nav item and listeners', () => {
  const h = harness();
  const tab = h.createTab('https://example.com');

  assert.equal(h.tabs().length, 1);
  assert.equal(h.nextTabId(), 2, 'ids grow monotonically');
  assert.equal(tab.view.getAttribute('src'), 'https://example.com');
  assert.equal(tab.wrapper.className, 'browser-tab-view');

  // Навигационный элемент встаёт над кнопкой «Новая вкладка».
  const list = h.element('browser-tabs');
  assert.equal(list.children[0], tab.navItem);
  assert.equal(list.children[1], h.element('new-browser-tab'));
  assert.equal(tab.navItem.dataset.browserTab, '1');
  // Крестик закрытия — часть вкладки: кнопки создания он не заменяет.
  assert.ok(
    tab.navItem.children.some(child => child.className === 'browser-tab-close'),
    'the tab keeps its close button'
  );

  // Все события, от которых зависит захват и индикатор звука.
  for (const type of ['dom-ready', 'media-started-playing', 'media-paused', 'page-title-updated', 'did-navigate', 'did-fail-load']) {
    assert.ok(tab.view.listeners.has(type), `webview must listen for ${type}`);
  }
  // Пока заголовок не пришёл, подпись — позиция в списке.
  assert.equal(tab.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 1 }));
  assert.deepEqual(h.captureIpc.start, [], 'capture waits for dom-ready');
});

test('dom-ready starts the capture once and syncs the volume', async () => {
  const h = harness();
  h.run('browserVolume = 0.5');
  const tab = h.createTab();

  tab.view.emit('dom-ready');
  await h.flush();
  assert.deepEqual(h.captureIpc.start, [{ id: tab.view.getWebContentsId(), gain: 0.5 }]);
  assert.deepEqual(h.captureIpc.volume, [0.5], 'the slider value is pushed to the mixer');
  assert.equal(tab.captureRequested, true);
  assert.equal(tab.captureBusy, false);

  tab.view.emit('dom-ready');
  await h.flush();
  assert.equal(h.captureIpc.start.length, 1, 'a second dom-ready must not re-request capture');
});

test('dom-ready injects the YouTube pause-dialog auto-confirm into the webview', () => {
  const h = harness();
  const tab = h.createTab('https://www.youtube.com');

  assert.equal((tab.view.executedScripts || []).length, 0, 'no injection before dom-ready');

  tab.view.emit('dom-ready');
  const scripts = tab.view.executedScripts || [];
  assert.equal(scripts.length, 1, 'dom-ready injects exactly one script');
  const script = scripts[0];
  assert.ok(script.includes('yt-confirm-dialog-renderer'), 'the script watches for the pause dialog');
  assert.ok(script.includes('#confirm-button'), 'the script clicks the confirm ("Yes") button');
  assert.ok(script.includes('video.paused'), 'the script only clicks while the player is actually paused');
  assert.ok(script.includes('youtube.com') && script.includes('youtu.be'),
    'the script scopes itself to YouTube hosts');
  assert.ok(script.includes('MutationObserver'), 'the script keeps watching after the initial check');
  assert.ok(script.includes('__hdabAutoConfirm'), 'the script guards against a double install');

  // Полная перезагрузка страницы даёт свежий контекст: dom-ready инъектирует
  // снова, а in-page guard не даст повесить observer дважды.
  tab.view.emit('dom-ready');
  assert.equal((tab.view.executedScripts || []).length, 2,
    'a reloaded page gets a fresh injection');
});

test('a webview without executeJavaScript does not break dom-ready', () => {
  const h = harness();
  const tab = h.createTab('https://example.com');
  tab.view.executeJavaScript = undefined;
  assert.doesNotThrow(() => tab.view.emit('dom-ready'));
});

test('a retrying result keeps the reconnect status on the tab', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.resolve({ ok: false, retrying: true, message: 'reconnecting-now' }));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.statusState.kind, 'raw');
  assert.equal(tab.statusState.raw, 'reconnecting-now');
  assert.equal(tab.captureRequested, true, 'the main process owns the retry, the renderer must not double it');
});

test('a failed capture arms exactly one retry timer', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.reject(new Error('capture refused')));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.captureRequested, false);
  assert.equal(tab.statusState.key, 'browserRetrying');
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0].delay, 1500);

  h.setCaptureResult(() => Promise.resolve({ ok: true, message: 'capture-active' }));
  h.firePendingTimers();
  await h.flush();
  assert.equal(h.captureIpc.start.length, 2, 'the timer re-runs the capture request');
});

test('a non-retrying failure keeps captureRequested false and arms the renderer retry', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.resolve({ ok: false, retrying: false, message: 'tab is gone' }));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.captureRequested, false, 'nobody promised a reconnect, the tab stays retryable');
  assert.equal(tab.statusState.kind, 'key');
  assert.equal(tab.statusState.key, 'browserRetrying');
  assert.equal(tab.statusState.args.error, 'tab is gone');
  assert.equal(h.timers.size, 1, 'the renderer schedules its own retry');

  h.setCaptureResult(() => Promise.resolve({ ok: true, message: 'capture-active' }));
  h.firePendingTimers();
  await h.flush();
  assert.equal(h.captureIpc.start.length, 2, 'the armed timer re-runs the capture request');
  assert.equal(tab.captureRequested, true);
});

test('renderer capture retries back off from 1.5 s to the 10 s ceiling and reset on success', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.reject(new Error('capture refused')));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  const delays = [];
  for (let i = 0; i < 5; i++) {
    assert.equal(h.timers.size, 1, 'exactly one retry timer is armed');
    delays.push([...h.timers.values()][0].delay);
    h.firePendingTimers();
    await h.flush();
  }
  assert.deepEqual(delays, [1500, 3000, 6000, 10000, 10000],
    'the backoff grows and is capped at 10 s instead of spamming every 1.5 s');

  // Успешный захват сбрасывает счётчик: следующий сбой снова начнётся с базы.
  h.setCaptureResult(() => Promise.resolve({ ok: true, message: 'capture-active' }));
  h.firePendingTimers();
  await h.flush();
  assert.equal(tab.captureRequested, true);
  assert.equal(tab.captureRetryAttempts, 0, 'a success resets the retry budget');

  h.setCaptureResult(() => Promise.reject(new Error('boom')));
  tab.view.emit('render-process-gone');
  tab.view.emit('dom-ready');
  await h.flush();
  assert.equal([...h.timers.values()][0].delay, 1500, 'after a success the backoff restarts from the base');
});

test('an applicationClosing refusal shows the message without arming a retry', async () => {
  const h = harness();
  h.setCaptureResult(() => Promise.resolve({ ok: false, retrying: false, code: 'applicationClosing', message: 'Приложение закрывается.' }));
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  await h.flush();

  assert.equal(tab.captureRequested, false);
  assert.equal(h.timers.size, 0, 'no retry loop while the app is closing');
  assert.equal(tab.statusState.kind, 'raw');
  assert.equal(tab.statusState.raw, h.i18n().t('applicationClosing'));
});

test('playing media lights the speaker on that tab only', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();

  first.view.emit('media-started-playing');
  assert.equal(first.navItem.classes.has('is-playing'), true);
  assert.equal(second.navItem.classes.has('is-playing'), false);

  first.view.emit('media-paused');
  assert.equal(first.navItem.classes.has('is-playing'), false);
});

test('a page title replaces the default label and follows the list position', () => {
  const h = harness();
  const first = h.createTab();
  h.createTab();
  assert.equal(first.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 1 }));

  first.view.emit('page-title-updated', { title: '  Live set  ' });
  assert.equal(first.labelElement.textContent, 'Live set');
  assert.equal(first.selectButton.title, 'Live set');

  // Позиция, а не постоянный номер: после реордера подписи перенумеровываются.
  h.run('reorderBrowserTabs(2, 1, false)');
  const second = h.tabs()[0];
  assert.equal(second.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 1 }));
});

test('activating a tab hides only inactive pages and syncs the address bar', () => {
  const h = harness();
  const first = h.createTab('https://one.example');
  const second = h.createTab('https://two.example');
  h.run('navigateToTab("browser")');

  h.run(`activateBrowserTab(${second.id})`);
  assert.equal(h.activeTabId(), second.id);
  assert.equal(second.wrapper.classes.has('hidden'), false);
  assert.equal(first.wrapper.classes.has('hidden'), true);
  assert.equal(h.element('browser-url').value, 'https://two.example', 'both pages stay loaded');

  // Навигация страницы активной вкладки пишется в адресную строку.
  second.view.emit('did-navigate', { url: 'https://two.example/watch', isMainFrame: true });
  assert.equal(h.element('browser-url').value, 'https://two.example/watch');
  // Неактивная вкладка адресную строку не трогает.
  first.view.emit('did-navigate', { url: 'https://one.example/other', isMainFrame: true });
  assert.equal(h.element('browser-url').value, 'https://two.example/watch');
});

test('selection follows the active tab through switching, reordering and closing', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  const third = h.createTab();
  const assertSelected = selected => {
    const tabs = Array.from(h.tabs());
    assert.deepEqual(tabs.filter(tab => tab.navItem.classes.has('active')).map(tab => tab.id), [selected.id]);
    assert.deepEqual(tabs.filter(tab => !tab.wrapper.classes.has('hidden')).map(tab => tab.id), [selected.id]);
    assert.equal(selected.selectButton.getAttribute('aria-current'), 'page');
  };

  h.run(`activateBrowserTab(${third.id})`);
  assertSelected(third);
  h.run(`activateBrowserTab(${second.id})`);
  assertSelected(second);
  h.run(`reorderBrowserTabs(${second.id}, ${first.id}, false)`);
  assertSelected(second);
  h.run(`closeBrowserTab(${second.id})`);
  assertSelected(first);
});

test('closing a tab stops its capture and activates the neighbour on the left', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  const third = h.createTab();
  h.run(`activateBrowserTab(${second.id})`);
  h.run(`browserTabs[1].captureId = 555`);

  h.run(`closeBrowserTab(${second.id})`);
  assert.deepEqual(h.captureIpc.stop, [555], 'the closed tab must stop its capture');
  assert.equal(h.activeTabId(), first.id);
  assert.equal(h.tabs().length, 2);
  assert.equal(h.element('browser-tabs').children.includes(second.navItem), false);
  assert.equal(h.element('browser-view-frame').children.includes(second.wrapper), false);
  assert.equal(third.labelElement.textContent, h.i18n().t('browserTabDefault', { n: 2 }));

  // Закрытие последней вкладки возвращает панель в пустое состояние.
  h.run(`closeBrowserTab(${first.id})`);
  h.run(`closeBrowserTab(${third.id})`);
  assert.equal(h.activeTabId(), null);
  assert.equal(h.element('browser-empty').classes.has('hidden'), false);
  assert.equal(h.element('browser-url').disabled, true);
  assert.deepEqual(h.captureIpc.stop, [555], 'a tab without captureId must not call stop');
});

test('reorder keeps model and DOM in one order', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  const third = h.createTab();

  h.run(`reorderBrowserTabs(${first.id}, ${third.id}, true)`);
  assert.deepEqual(h.tabIds(), [second.id, third.id, first.id]);
  const list = h.element('browser-tabs');
  const navOrder = list.children.slice(0, 3).map(node => h.tabs().find(tab => tab.navItem === node).id);
  assert.deepEqual(navOrder, [second.id, third.id, first.id], 'the DOM must follow the model');

  // Перенос на себя и на отсутствующую вкладку — no-op.
  const order = h.tabIds();
  h.run(`reorderBrowserTabs(${first.id}, ${first.id}, true)`);
  h.run('reorderBrowserTabs(999, 1, false)');
  assert.deepEqual(h.tabIds(), order);
});

test('a click synthesised right after a drag must not switch tabs', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  h.run(`activateBrowserTab(${first.id})`);

  // Перетаскивание первой вкладки на вторую.
  first.navItem.emit('dragstart', { dataTransfer: dragTransfer() });
  second.navItem.emit('dragover', { clientY: 5, preventDefault() {}, dataTransfer: dragTransfer() });
  assert.equal(second.navItem.classes.has('drop-before'), true, 'the upper half marks drop-before');
  second.navItem.emit('drop', { clientY: 5, preventDefault() {}, dataTransfer: dragTransfer() });
  assert.deepEqual(h.tabIds(), [first.id, second.id]);
  assert.ok(h.lastDropAt() > 0, 'the drop time is remembered');

  // Синтезированный клик после drop (detail === 0 и свежая отметка) игнорируется.
  second.selectButton.emit('click', { detail: 0 });
  assert.equal(h.activeTabId(), first.id);

  // Настоящий клик позже открывает вкладку.
  h.setLastDropAt(Date.now() - 5000);
  second.selectButton.emit('click', { detail: 1 });
  assert.equal(h.activeTabId(), second.id);
  assert.deepEqual(h.navigations, ['browser']);
});

test('a keyboard Enter without a preceding drag activates the tab', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  h.run(`activateBrowserTab(${first.id})`);
  h.setLastDropAt(Date.now() - 5000);

  // Enter с клавиатуры приходит с detail === 0: прежняя проверка detail
  // блокировала активацию вкладки без мыши.
  second.selectButton.emit('click', { detail: 0 });
  assert.equal(h.activeTabId(), second.id);
  assert.deepEqual(h.navigations, ['browser']);
});

test('a drag that leaves towards a child button keeps the insertion mark', () => {
  const h = harness();
  const first = h.createTab();
  const second = h.createTab();
  first.navItem.emit('dragstart', { dataTransfer: dragTransfer() });

  second.navItem.emit('dragover', { clientY: 35, preventDefault() {}, dataTransfer: dragTransfer() });
  assert.equal(second.navItem.classes.has('drop-after'), true);

  // Уход курсора на дочернюю кнопку — не уход с вкладки.
  second.navItem.emit('dragleave', { relatedTarget: second.selectButton });
  assert.equal(second.navItem.classes.has('drop-after'), true, 'a child must not clear the mark');

  // Уход с вкладки гасит маркер.
  second.navItem.emit('dragleave', { relatedTarget: null });
  assert.equal(second.navItem.classes.has('drop-after'), false);
});

test('capture source ended and restored move the tab status', () => {
  const h = harness();
  const tab = h.createTab();
  h.run('browserTabs[0].captureId = 700');

  h.sourceCallbacks.ended[0](700);
  assert.equal(tab.statusState.key, 'browserCaptureRestoring');

  h.sourceCallbacks.restored[0](700);
  assert.equal(tab.statusState.key, 'browserCaptureRestored');
  assert.equal(tab.captureRequested, true);

  // Событие чужого источника вкладку не трогает.
  h.sourceCallbacks.ended[0](999);
  assert.equal(tab.statusState.key, 'browserCaptureRestored');
});

test('a renderer crash resets the tab capture state', () => {
  const h = harness();
  const tab = h.createTab();
  tab.view.emit('dom-ready');
  h.run('browserTabs[0].captureRequested = true');

  tab.view.emit('render-process-gone');
  assert.equal(tab.domReady, false);
  assert.equal(tab.captureRequested, false);
  assert.equal(tab.playing, false);
  assert.equal(tab.statusState.key, 'browserRestarting');
});

test('a cancelled page load (ERR_ABORTED) is not a navigation error', () => {
  const h = harness();
  const tab = h.createTab('https://www.youtube.com');
  h.run(`activateBrowserTab(${tab.id})`);
  tab.view.emit('did-start-navigation', { isMainFrame: true });
  assert.equal(tab.statusState.key, 'browserPageChanging');

  // -3 = ERR_ABORTED: вкладку закрыли, начали новый переход или YouTube
  // сделал редирект. Статус «страница меняется» должен остаться.
  tab.view.emit('did-fail-load', {
    errorCode: -3,
    errorDescription: 'ERR_ABORTED',
    isMainFrame: true
  });
  assert.equal(tab.statusState.key, 'browserPageChanging');
  assert.equal(tab.domReady, false, 'the load never became ready');
});

test('a real page load failure is shown on the active tab', () => {
  const h = harness();
  const tab = h.createTab('https://example.com');
  h.run(`activateBrowserTab(${tab.id})`);

  tab.view.emit('did-fail-load', {
    errorCode: -105,
    errorDescription: 'ERR_NAME_NOT_RESOLVED',
    isMainFrame: true
  });
  assert.equal(tab.statusState.key, 'browserNavigationFailed');
  assert.equal(tab.statusState.args.error, 'ERR_NAME_NOT_RESOLVED');
  assert.equal(
    h.element('browser-audio-status').textContent,
    h.i18n().t('browserNavigationFailed', { error: 'ERR_NAME_NOT_RESOLVED' })
  );

  // Сбой субфрейма не должен перебивать статус всей вкладки.
  tab.view.emit('did-fail-load', {
    errorCode: -105,
    errorDescription: 'ERR_NAME_NOT_RESOLVED',
    isMainFrame: false
  });
  assert.equal(tab.statusState.key, 'browserNavigationFailed');
  assert.equal(tab.statusState.args.error, 'ERR_NAME_NOT_RESOLVED');
});

test('a failing capture stop never keeps the tab in the interface', async () => {
  const h = harness();
  const tab = h.createTab();
  h.run(`activateBrowserTab(${tab.id})`);
  h.run('browserTabs[0].captureId = 777');
  h.run('browserTabs[0].captureBusy = true');

  let calls = 0;
  h.hdab.stopBrowserAudioCapture = () => {
    calls += 1;
    return Promise.reject(new Error('stop failed'));
  };

  h.run(`closeBrowserTab(${tab.id})`);
  await h.flush();

  assert.equal(calls, 1, 'the tab asks to stop its capture');
  assert.deepEqual(h.tabIds(), [], 'the closed tab leaves the model');
  assert.equal(h.element('browser-view-frame').children.length, 0, 'no webview stays in the DOM');
  assert.equal(h.element('browser-tabs').children.length, 1, 'only the new-tab button remains');
  assert.equal(h.element('browser-empty').classes.has('hidden'), false, 'the empty hint is shown');
});

test('a tab closed while its capture is starting never comes back', async () => {
  const h = harness();
  let resolveStart;
  h.setCaptureResult(() => new Promise(resolve => { resolveStart = resolve; }));
  const tab = h.createTab();
  h.run(`activateBrowserTab(${tab.id})`);
  h.run('browserTabs[0].domReady = true');
  h.tabs()[0].view.emit('dom-ready');
  await h.flush();
  assert.equal(h.run('browserTabs[0].captureBusy'), true, 'the capture is still in flight');

  h.run(`closeBrowserTab(${tab.id})`);
  assert.deepEqual(h.tabIds(), []);
  assert.equal(h.element('browser-view-frame').children.length, 0);

  // Поздний ответ старта не должен вернуть вкладку или оживить захват.
  resolveStart({ ok: true, message: 'capture-active' });
  await h.flush();

  assert.deepEqual(h.tabIds(), []);
  assert.equal(h.element('browser-view-frame').children.length, 0);
  assert.equal(h.captureIpc.stop.length, 2, 'the late start is stopped again');
});

test('a custom theme repaints every derived interface token', () => {
  const h = harness();
  h.run(`applyTheme({
    highlightStrength: 40,
    colors: {
      bg: '#f4f5f7',
      interface: '#ffffff',
      interface2: '#e9eaee',
      interface3: '#dfe1e6',
      button: '#3a3d45',
      line: '#111111',
      text: '#1a1c20',
      highlight: '#00ff00'
    }
  })`);

  const style = h.themeStyle();
  // Базовые поверхности.
  assert.equal(style['--bg'], '#f4f5f7');
  assert.equal(style['--inset'], '#f4f5f7', 'inset follows the background');
  assert.equal(style['--sidebar'], '#ffffff');
  assert.equal(style['--surface'], '#e9eaee');
  assert.equal(style['--surface-raised'], 'color-mix(in srgb, #e9eaee 97%, #1a1c20)');
  assert.equal(style['--surface-hover'], 'color-mix(in srgb, #e9eaee 95%, #1a1c20)');
  assert.equal(style['--interface3'], '#dfe1e6');
  assert.equal(style['--topbar'], 'color-mix(in srgb, #ffffff 92%, transparent)');

  // Производные текста и кнопок, которые раньше оставались тёмными.
  assert.equal(style['--text'], '#1a1c20');
  assert.equal(style['--muted'], '#1a1c20', 'muted follows the text color');
  assert.equal(style['--subtle'], '#1a1c20', 'subtle follows the text color');
  assert.equal(style['--accent-bright'], 'color-mix(in srgb, #1a1c20 84%, #f4f5f7)');
  assert.equal(style['--accent-soft'], 'color-mix(in srgb, #1a1c20 10%, transparent)');
  // Подсветка окрашивает все состояния кнопок: доля её яркости в заливке.
  assert.equal(style['--btn-bg'], 'color-mix(in srgb, #00ff00 6%, #3a3d45)');
  assert.equal(style['--btn-bg-primary'], 'color-mix(in srgb, #00ff00 7%, #3a3d45)');
  assert.equal(style['--btn-bg-hover'], 'color-mix(in srgb, #00ff00 10%, #3a3d45)');
  assert.equal(style['--btn-bg-active'], 'color-mix(in srgb, #00ff00 16%, #3a3d45)');
  assert.equal(style['--btn-surface'], 'color-mix(in srgb, #00ff00 2%, #dfe1e6)');
  assert.equal(style['--btn-border-hover'], 'color-mix(in srgb, #00ff00 18%, transparent)');

  // Обводки: пикер хранит цвет, прозрачность задают три производных токена.
  assert.equal(style['--line'], 'color-mix(in srgb, #111111 14%, transparent)');
  assert.equal(style['--line-strong'], 'color-mix(in srgb, #111111 22%, transparent)');
  assert.equal(style['--line-soft'], 'color-mix(in srgb, #111111 7%, transparent)');

  // Подсветка: цвет отдельный, яркость управляет прозрачностью и заливкой.
  assert.equal(style['--highlight'], '#00ff00');
  assert.equal(style['--highlight-bar'], 'color-mix(in srgb, #00ff00 40%, transparent)');
  assert.equal(style['--highlight-soft'], 'color-mix(in srgb, #00ff00 8%, transparent)');
  assert.equal(style['--highlight-fill'], 'color-mix(in srgb, #00ff00 9%, transparent)');
  assert.equal(style['--highlight-hover'], 'color-mix(in srgb, #00ff00 4%, transparent)');

  // Светлый фон обязан переключить нативные контролы на светлую схему.
  assert.equal(h.themeColorScheme(), 'light');
});

test('the default theme keeps the shipped palette', () => {
  const h = harness();
  h.run(`applyTheme({
    highlightStrength: 100,
    colors: {
      bg: '#000000',
      interface: '#000000',
      interface2: '#000000',
      interface3: '#161616',
      button: '#373737',
      line: '#ffffff',
      text: '#ffffff',
      highlight: '#ffffff'
    }
  })`);

  const style = h.themeStyle();
  assert.equal(style['--bg'], '#000000');
  assert.equal(style['--sidebar'], '#000000');
  assert.equal(style['--surface'], '#000000');
  assert.equal(style['--line'], 'color-mix(in srgb, #ffffff 14%, transparent)');
  assert.equal(style['--muted'], '#ffffff');
  assert.equal(style['--subtle'], '#ffffff');
  assert.equal(style['--accent-bright'], 'color-mix(in srgb, #ffffff 84%, #000000)');
  assert.equal(style['--highlight-bar'], 'color-mix(in srgb, #ffffff 100%, transparent)');
  assert.equal(style['--highlight-soft'], 'color-mix(in srgb, #ffffff 20%, transparent)');
  assert.equal(style['--highlight-fill'], 'color-mix(in srgb, #ffffff 22%, transparent)');
  assert.equal(style['--highlight-hover'], 'color-mix(in srgb, #ffffff 10%, transparent)');
  // Кнопки по умолчанию: белая подсветка подмешана в «Кнопки» #373737.
  assert.equal(style['--btn-bg'], 'color-mix(in srgb, #ffffff 14%, #373737)');
  assert.equal(style['--btn-bg-primary'], 'color-mix(in srgb, #ffffff 18%, #373737)');
  assert.equal(style['--btn-bg-hover'], 'color-mix(in srgb, #ffffff 26%, #373737)');
  assert.equal(style['--btn-bg-active'], 'color-mix(in srgb, #ffffff 40%, #373737)');
  assert.equal(style['--btn-surface'], 'color-mix(in srgb, #ffffff 6%, #161616)');
  assert.equal(style['--btn-border-hover'], 'color-mix(in srgb, #ffffff 45%, transparent)');
  assert.equal(h.themeColorScheme(), 'dark');
});

test('zero highlight brightness removes the active glow', () => {
  const h = harness();
  h.run(`applyTheme({ highlightStrength: 0, colors: { highlight: '#ff0000' } })`);

  const style = h.themeStyle();
  assert.equal(style['--highlight'], '#ff0000', 'the chosen color is kept for future updates');
  assert.equal(style['--highlight-bar'], 'color-mix(in srgb, #ff0000 0%, transparent)');
  assert.equal(style['--highlight-soft'], 'color-mix(in srgb, #ff0000 0%, transparent)');
  assert.equal(style['--highlight-fill'], 'color-mix(in srgb, #ff0000 0%, transparent)');
  assert.equal(style['--highlight-hover'], 'color-mix(in srgb, #ff0000 0%, transparent)');
  // При нулевой яркости кнопки возвращаются к чистому тону «Кнопки».
  assert.equal(style['--btn-bg'], 'color-mix(in srgb, #ff0000 0%, #373737)');
  assert.equal(style['--btn-bg-hover'], 'color-mix(in srgb, #ff0000 0%, #373737)');
  assert.equal(style['--btn-bg-active'], 'color-mix(in srgb, #ff0000 0%, #373737)');
  assert.equal(style['--btn-surface'], 'color-mix(in srgb, #ff0000 0%, #161616)');
  assert.equal(style['--btn-border-hover'], 'color-mix(in srgb, #ff0000 0%, transparent)');
});
