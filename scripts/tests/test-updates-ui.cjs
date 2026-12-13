// Кнопка проверки обновлений: её disabled принадлежит renderUpdates(), а не
// обработчику клика. Снимок, вернувшийся с идущей загрузкой, должен оставить
// кнопку выключенной; ошибка проверки, наоборот, возвращает её для повтора.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const rendererSource = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');

const STATE_START = 'let updatesState = { components: {} };';
const STATE_END = 'function t(key, args) {';
const CLICK_START = "document.getElementById('updates-check').addEventListener('click', async () => {";
const CLICK_END = '\n(async () => {';

function slice(start, end, label) {
  const from = rendererSource.indexOf(start);
  const to = rendererSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing renderer boundaries: ${label}`);
  return rendererSource.slice(from, to);
}

function harness() {
  const nodes = new Map();
  const listeners = new Map();
  const alerts = [];
  const element = id => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        textContent: '',
        disabled: false,
        hidden: false,
        style: {},
        addEventListener: (type, handler) => listeners.set(`${id}:${type}`, handler)
      });
    }
    return nodes.get(id);
  };
  const bridge = {
    checkUpdates: async () => ({ components: {} })
  };
  const context = vm.createContext({
    window: { hdab: bridge },
    document: {
      getElementById: element,
      querySelector: () => element('updates-progress-wrapper')
    },
    console: { error() {}, warn() {}, info() {}, log() {} },
    t: key => key,
    i18n: { runtimeMessage: message => message },
    showAppAlert: async message => { alerts.push(message()); }
  });
  vm.runInContext(slice(STATE_START, STATE_END, 'updates state'), context);
  vm.runInContext(slice(CLICK_START, CLICK_END, 'updates click'), context);
  const run = code => vm.runInContext(code, context);

  return {
    context,
    run,
    alerts,
    button: () => element('updates-check'),
    status: () => element('updates-status'),
    render: () => run('renderUpdates()'),
    click: () => listeners.get('updates-check:click')()
  };
}

test('a busy snapshot keeps the check button disabled after the click resolves', async () => {
  const h = harness();
  h.render();
  assert.equal(h.button().disabled, false, 'an idle state enables the check');

  let resolveCheck;
  h.context.window.hdab.checkUpdates = () => new Promise(resolve => { resolveCheck = resolve; });
  const pending = h.click();
  assert.equal(h.button().disabled, true, 'the click locks the button immediately');

  // Снимок содержит чужую загрузку: renderUpdates обязан оставить disabled,
  // даже если ручная проверка уже завершилась.
  resolveCheck({
    components: {
      ytDlp: { status: 'ready' },
      ffmpeg: { status: 'downloading', progress: 40 }
    }
  });
  await pending;
  assert.equal(h.button().disabled, true, 'the download keeps the button locked');
});

test('a failed check leaves the button available for a retry', async () => {
  const h = harness();
  h.render();
  h.context.window.hdab.checkUpdates = async () => { throw new Error('offline'); };

  await h.click();
  assert.equal(h.alerts.length, 1, 'the failure is surfaced');
  assert.equal(h.button().disabled, false, 'the idle state re-enables the check');
});

test('a busy update source gets its own message instead of a network error', () => {
  const h = harness();
  h.run(`updatesState = { components: {
    ytDlp: { status: 'ready' },
    ffmpeg: { status: 'error', errorCode: 'updatesSourceBusy' }
  } }`);
  h.render();
  assert.equal(h.status().textContent, 'updatesSourceBusy');
});
