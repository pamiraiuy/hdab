// Детектор тишины/DRM для захваченных вкладок браузера: если вкладка с активным
// захватом не издаёт звука дольше BROWSER_SILENCE_TIMEOUT_MS, в строке
// состояния браузера показывается «browserSilent». Звук вернулся — статус
// снимается. Проверка выключается на паузе, навигации и закрытии вкладки.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer-browser.js'), 'utf8');
const i18nSource = fs.readFileSync(path.join(root, 'src/i18n.js'), 'utf8');
const coreSource = fs.readFileSync(path.join(root, 'src/renderer-core.js'), 'utf8');

function block(start, end) {
  const from = rendererSource.indexOf(start);
  const to = rendererSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in renderer: ${start}`);
  return rendererSource.slice(from, to);
}

function harness() {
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
      this.audible = false;
      this._classListBacking = null;
    }
    set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
    get className() { return [...this.classes].join(' '); }
    get classList() {
      if (!this._classListBacking) {
        const classes = this.classes;
        this._classListBacking = {
          add: (...names) => names.forEach(name => classes.add(name)),
          remove: (...names) => names.forEach(name => classes.delete(name)),
          toggle: (name, force) => {
            const on = force === undefined ? !classes.has(name) : Boolean(force);
            if (on) {
              classes.add(name);
            } else {
              classes.delete(name);
            }
            return on;
          },
          contains: name => classes.has(name)
        };
      }
      return this._classListBacking;
    }
    set classList(value) {
      this._classListBacking = value;
    }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    append(...kids) { kids.forEach(kid => this.appendChild(kid)); }
    insertBefore(node, reference) {
      const existing = this.children.indexOf(node);
      if (existing >= 0) {
        this.children.splice(existing, 1);
      }
      node.parent = this;
      const at = reference ? this.children.indexOf(reference) : -1;
      if (at >= 0) {
        this.children.splice(at, 0, node);
      } else {
        this.children.push(node);
      }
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
    executeJavaScript(code) {
      this.executedScripts = this.executedScripts || [];
      this.executedScripts.push(String(code));
      return Promise.resolve();
    }
    isCurrentlyAudible() { return this.audible; }
  }

  let nextWebContentsId = 0;
  const elementsById = new Map();
  const element = id => {
    if (!elementsById.has(id)) elementsById.set(id, new FakeElement('div'));
    return elementsById.get(id);
  };
  element('browser-tabs').appendChild(element('new-browser-tab'));
  const navItems = [new FakeElement('button'), new FakeElement('button')];
  const browserAudioStatusEl = new FakeElement('div');
  const documentStub = {
    activeElement: null,
    documentElement: { lang: 'ru' },
    getElementById: id => id === 'browser-audio-status' ? browserAudioStatusEl : element(id),
    createElement: tag => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: selector => (selector === '.nav' ? navItems : [])
  };

  const captureIpc = { start: [], stop: [], volume: [] };
  const hdab = {
    startBrowserAudioCapture: (id, gain) => {
      captureIpc.start.push({ id, gain });
      return Promise.resolve({ ok: true, message: 'capture-active' });
    },
    stopBrowserAudioCapture: id => { captureIpc.stop.push(id); return Promise.resolve({ ok: true }); },
    setBrowserAudioVolume: value => { captureIpc.volume.push(value); return Promise.resolve({ ok: true }); },
    onCaptureSourceEnded() {}, onCaptureSourceRestored() {},
    onImportProgress() {}, onDiscordStatus() {}, onYtDlpProgress() {}, onUpdateStatus() {}
  };

  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    window: { hdab },
    document: documentStub,
    browserAudioStatus: browserAudioStatusEl,
    console: { error() {}, warn() {}, info() {}, log() {} },
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => { timers.set(++nextTimer, { callback, delay, interval: true }); return nextTimer; },
    clearInterval: id => timers.delete(id),
    Date,
    setDiscordConnectionMode() {},
    navigateToTab: () => {},
    playerBar: new FakeElement('div')
  });

  vm.runInContext(i18nSource, context);
  // Чистые помощники, которые использует вырезанная секция вкладок.
  vm.runInContext(coreSource, context);
  vm.runInContext(`
    const {
      fmt, escapeHtml, toFileUrl, clampVolume, volumeAfterWheel, createVolumeSaver
    } = globalThis.hdabRendererCore;
    const i18n = window.hdabI18n;
    const t = (key, args) => i18n.t(key, args);
    const browserTabs = [];
    let activeBrowserTabId = null;
    let nextBrowserTabId = 1;
    let draggedTabId = null;
    let lastTabDropAt = 0;
    const DEFAULT_BROWSER_URL = ${JSON.stringify((rendererSource.match(/const DEFAULT_BROWSER_URL = '([^']+)';/) || [])[1])};
    const BROWSER_SILENCE_TIMEOUT_MS = 10_000;
    const BROWSER_SILENCE_CHECK_INTERVAL_MS = 1_000;
  `, context);

  // Статусы, вкладки и детектор тишины — всё выполняется внутри контекста.
  vm.runInContext(block('function getActiveBrowserTab() {', 'function activateBrowserTab('), context);

  const run = code => vm.runInContext(code, context);
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  const fireInterval = () => {
    for (const [, timer] of [...timers.entries()]) {
      if (timer.interval) timer.callback();
    }
  };

  // Создать вкладку внутри контекста и вернуть её id.
  const createTab = () => run(`
    (() => {
      let _audible = false;
      const view = {
        getWebContentsId: () => 900 + browserTabs.length,
        isCurrentlyAudible: () => _audible,
        addEventListener: () => {},
        set audible(v) { _audible = Boolean(v); },
        get audible() { return _audible; }
      };
      const navItem = { classList: { add() {}, remove() {}, toggle() {}, contains() {} } };
      const selectButton = { appendChild() {}, classList: { add() {}, remove() {}, toggle() {}, contains() {} } };
      const labelElement = { textContent: '' };
      const tab = createBrowserTabState({
        id: ++nextBrowserTabId,
        view,
        wrapper: {},
        navItem,
        selectButton,
        labelElement,
        address: 'https://example.com'
      });
      browserTabs.push(tab);
      return tab.id;
    })()
  `);

  // Получить ссылку на вкладку по id (объект из контекста).
  const getTab = id => run(`browserTabs.find(t => t.id === ${id})`);

  // Установить audible для вкладки.
  const setAudible = (id, audible) => run(`
    (() => {
      const tab = browserTabs.find(t => t.id === ${id});
      if (tab) tab.view.audible = ${Boolean(audible)};
    })()
  `);

  // Установить активную вкладку.
  const setActiveTabId = id => run(`activeBrowserTabId = ${id}`);

  return {
    timers,
    run,
    flush,
    fireInterval,
    captureIpc,
    createTab,
    getTab,
    setAudible,
    setActiveTabId,
    activeTabId: () => run('activeBrowserTabId'),
    i18n: () => run('window.hdabI18n')
  };
}

test('silence check does not report when tab is audible', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setActiveTabId(tabId);
  h.setAudible(tabId, true);
  const tab = h.getTab(tabId);
  tab.captureRequested = true;
  tab.playing = true;
  h.run(`startSilenceCheck(browserTabs.find(t => t.id === ${tabId}))`);
  h.flush();
  // Звук есть — статус не должен переключиться на browserSilent.
  assert.notEqual(tab.statusState.key, 'browserSilent');
  assert.equal(tab.silentSince, null);
  assert.equal(tab.silenceReported, false);
});

test('silence check reports browserSilent after timeout', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setActiveTabId(tabId);
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = true;
  tab.playing = true;
  tab.silentSince = Date.now() - 20_000;
  h.run(`checkBrowserSilence(browserTabs.find(t => t.id === ${tabId}))`);

  assert.equal(tab.statusState.kind, 'key');
  assert.equal(tab.statusState.key, 'browserSilent');
  assert.equal(tab.silenceReported, true);
});

test('silence status clears when sound returns', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setActiveTabId(tabId);
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = true;
  tab.playing = true;
  tab.silentSince = Date.now() - 20_000;
  tab.silenceReported = true;
  tab.statusState = { kind: 'key', key: 'browserSilent', args: {} };

  h.setAudible(tabId, true);
  h.run(`checkBrowserSilence(browserTabs.find(t => t.id === ${tabId}))`);

  assert.equal(tab.statusState.key, 'browserCaptureActive');
  assert.equal(tab.silentSince, null);
  assert.equal(tab.silenceReported, false);
});

test('no silence report when capture not requested', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = false;
  tab.playing = true;
  tab.silentSince = Date.now() - 20_000;
  h.run(`checkBrowserSilence(browserTabs.find(t => t.id === ${tabId}))`);
  // Захват не запрошен — проверка не должна ничего делать, статус не browserSilent.
  assert.notEqual(tab.statusState.key, 'browserSilent');
  assert.equal(tab.silenceTimer, null);
});

test('no silence report when tab is paused', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = true;
  tab.playing = false;
  tab.silentSince = Date.now() - 20_000;
  h.run(`checkBrowserSilence(browserTabs.find(t => t.id === ${tabId}))`);
  assert.equal(tab.silenceTimer, null);
  assert.equal(tab.silentSince, null);
});

test('silence timer fires at interval and reports after timeout', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setActiveTabId(tabId);
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = true;
  tab.playing = true;

  h.run(`startSilenceCheck(browserTabs.find(t => t.id === ${tabId}))`);
  h.flush();

  // First check: silentSince set, not reported yet
  assert.equal(tab.silentSince !== null, true);
  assert.equal(tab.silenceReported, false);

  // Set silentSince far in past and fire the interval to trigger the report
  tab.silentSince = Date.now() - 20_000;
  h.fireInterval();
  assert.equal(tab.statusState.key, 'browserSilent');
  assert.equal(tab.silenceReported, true);
});

test('startSilenceCheck stops immediately when not playing', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = true;
  tab.playing = false;
  h.run(`startSilenceCheck(browserTabs.find(t => t.id === ${tabId}))`);
  assert.equal(tab.silenceTimer, null);
});

test('startSilenceCheck stops immediately when capture not requested', () => {
  const h = harness();
  const tabId = h.createTab();
  h.setAudible(tabId, false);
  const tab = h.getTab(tabId);
  tab.captureRequested = false;
  tab.playing = true;
  h.run(`startSilenceCheck(browserTabs.find(t => t.id === ${tabId}))`);
  assert.equal(tab.silenceTimer, null);
});
