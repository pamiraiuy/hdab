// Модальный диалог приложения: фокус, Escape, фон и очередь. Правка добавила
// удержание фокуса (Tab) внутри диалога — нативный <dialog> его не даёт, и
// фокус уходил на страницу под модальным окном.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
// Диалоги живут в отдельном файле: тест исполняет его целиком, а не срез
// renderer.js. Это заодно закрепляет, что секция действительно вынесена.
const dialogSource = fs.readFileSync(path.join(root, 'src/renderer-dialogs.js'), 'utf8');

function block() {
  assert.ok(dialogSource.includes("const appDialog = document.getElementById('app-dialog');"),
    'renderer-dialogs.js must declare the dialog nodes');
  return dialogSource;
}

function harness() {
  // --- Фейковый DOM ровно для блока диалога ---
  const registry = new Map();
  const element = id => {
    if (!registry.has(id)) {
      const node = new EventEmitter();
      node.id = id;
      node.textContent = '';
      node.title = '';
      node.hidden = false;
      node.isConnected = true;
      node.style = {};
      node.focus = () => { documentStub.activeElement = node; focused.push(node); };
      node.click = () => node.emit('click');
      node.showModal = () => { modalShown += 1; };
      node.close = () => { modalClosed += 1; };
      node.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: 300 });
      // Код диалога пользуется DOM-событиями, тест — EventEmitter.
      node.addEventListener = (type, handler) => node.on(type, handler);
      node.removeEventListener = (type, handler) => node.off(type, handler);
      registry.set(id, node);
    }
    return registry.get(id);
  };
  const documentStub = {
    activeElement: null,
    getElementById: element
  };

  let modalShown = 0;
  let modalClosed = 0;
  const focused = [];

  const context = vm.createContext({
    document: documentStub,
    t: key => key,
    console: { error() {}, warn() {}, info() {}, log() {} }
  });
  vm.runInContext(block(), context);
  const run = code => vm.runInContext(code, context);
  const dialog = () => element('app-dialog');
  const cancelButton = () => element('app-dialog-cancel');
  const confirmButton = () => element('app-dialog-confirm');
  const inputField = () => element('app-dialog-field');
  const inputBox = () => element('app-dialog-input');

  return {
    run,
    dialog,
    cancelButton,
    confirmButton,
    inputField,
    inputBox,
    document: documentStub,
    focused,
    modalShown: () => modalShown,
    modalClosed: () => modalClosed,
    // showAppAlert принимает функцию сообщения: оно вычисляется заново при
    // смене языка, поэтому renderAppDialog зовёт options.message().
    openAlert: () => run("showAppAlert(() => 'Что-то пошло не так')"),
    openConfirm: () => run("showAppDialog({ message: () => 'Удалить трек?', confirm: true })"),
    // Диалог ввода имени (плейлист): возвращает строку вместо true.
    openPrompt: () => run(
      "showAppDialog({ titleKey: 'playlistCreateTitle', message: () => 'Подсказка', input: { value: '' } })"
    ),
    pressTab: ({ shiftKey = false } = {}) => {
      let prevented = false;
      dialog().emit('keydown', { key: 'Tab', shiftKey, preventDefault: () => { prevented = true; } });
      return prevented;
    },
    pressEscape: () => {
      let prevented = false;
      dialog().emit('cancel', { preventDefault: () => { prevented = true; } });
      return prevented;
    }
  };
}

test('an alert opens the dialog and focuses its single button', () => {
  const h = harness();
  h.openAlert();
  assert.equal(h.modalShown(), 1);
  assert.equal(h.cancelButton().hidden, true, 'an alert hides Cancel');
  assert.equal(h.focused.at(-1), h.confirmButton(), 'focus starts on OK');
});

test('a confirm focuses Cancel so Enter does not destroy by default', () => {
  const h = harness();
  h.openConfirm();
  assert.equal(h.cancelButton().hidden, false);
  assert.equal(h.focused.at(-1), h.cancelButton(), 'the safe button gets focus');
});

test('Tab keeps the focus inside the dialog', () => {
  const h = harness();
  h.openAlert();
  const prevented = h.pressTab();
  assert.equal(prevented, true, 'Tab on the last button must not leave the dialog');
  assert.equal(h.focused.at(-1), h.confirmButton());

  h.pressTab({ shiftKey: true });
  assert.equal(h.focused.at(-1), h.confirmButton(), 'Shift+Tab on the first button stays inside');
});

test('a confirm dialog cycles focus between its two buttons', () => {
  const h = harness();
  h.openConfirm();
  assert.equal(h.focused.at(-1), h.cancelButton());

  // Промежуточный Tab — забота браузера: обработчик вмешивается только на
  // границах, поэтому переход Cancel → Confirm ему не перехватывать.
  assert.equal(h.pressTab(), false, 'an intermediate Tab belongs to the browser');
  h.confirmButton().focus(); // браузер сам перевёл фокус на Confirm

  const prevented = h.pressTab();
  assert.equal(prevented, true, 'Tab on the last button wraps inside the dialog');
  assert.equal(h.focused.at(-1), h.cancelButton());

  h.pressTab({ shiftKey: true });
  assert.equal(h.focused.at(-1), h.confirmButton(), 'Shift+Tab on the first button wraps to the last');
});

test('Escape closes the dialog as a cancellation', async () => {
  const h = harness();
  const confirmed = h.openConfirm();
  const prevented = h.pressEscape();
  assert.equal(prevented, true, 'the native Escape is handled by the app');
  assert.equal(h.modalClosed(), 1);
  assert.equal(await confirmed, false);
});

test('focus returns to the element that opened the dialog', async () => {
  const h = harness();
  const opener = h.dialog();
  h.document.activeElement = opener;
  const confirmed = h.openConfirm();
  assert.equal(h.focused.at(-1), h.cancelButton());

  h.cancelButton().emit('click');
  assert.equal(await confirmed, false);
  assert.equal(h.document.activeElement, opener, 'the page gets its focus back');
});

test('dialogs queue instead of stealing each other', async () => {
  const h = harness();
  const first = h.openAlert();
  const second = h.openAlert();
  assert.equal(h.modalShown(), 1, 'the second dialog waits');

  h.dialog().emit('cancel', { preventDefault() {} });
  assert.equal(await first, false);
  assert.equal(h.modalShown(), 2, 'the queued dialog opens after the first closes');
  h.dialog().emit('cancel', { preventDefault() {} });
  assert.equal(await second, false);
});

// --- Диалог ввода имени (название плейлиста) ---

test('an input dialog shows the field and focuses it', () => {
  const h = harness();
  const confirmed = h.openPrompt();
  assert.equal(h.inputField().hidden, false, 'the field appears');
  assert.equal(h.inputBox().value, '', 'the field starts with the given value');
  assert.equal(h.inputBox().placeholder, '', 'the field has no example text');
  assert.equal(h.cancelButton().hidden, false, 'an input dialog offers a visible Cancel');
  assert.equal(h.focused.at(-1), h.inputBox(), 'typing starts immediately');
  assert.equal(h.confirmButton().textContent, 'dialogOk', 'an input dialog confirms like an alert');
  h.cancelButton().emit('click');
  return confirmed;
});

test('confirming an input dialog resolves the typed value', async () => {
  const h = harness();
  const confirmed = h.openPrompt();
  h.inputBox().value = '  Вечернее  ';
  h.confirmButton().emit('click');
  assert.equal(await confirmed, 'Вечернее', 'the name is trimmed');
  // Поле скрывается вместе с закрытым диалогом: следующее открытие
  // перерисует его через renderAppDialog.
  assert.equal(h.modalClosed(), 1, 'the dialog closes with the value');
});

test('an empty name keeps the dialog open', () => {
  const h = harness();
  const confirmed = h.openPrompt();
  h.inputBox().value = '   ';
  h.confirmButton().emit('click');
  assert.equal(h.modalClosed(), 0, 'an empty name must not create anything');
  assert.equal(h.focused.at(-1), h.inputBox(), 'focus returns to the field');
  h.cancelButton().emit('click');
  return confirmed;
});

test('Enter in the field confirms the dialog', async () => {
  const h = harness();
  const confirmed = h.openPrompt();
  h.inputBox().value = 'Новое';
  h.inputBox().emit('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(await confirmed, 'Новое');
});

test('the focus cycle includes the input field', () => {
  const h = harness();
  const confirmed = h.openPrompt();
  // Tab с последней кнопки уходит на поле ввода, а не на страницу.
  h.confirmButton().focus();
  const prevented = h.pressTab();
  assert.equal(prevented, true);
  assert.equal(h.focused.at(-1), h.inputBox());
  h.cancelButton().emit('click');
  return confirmed;
});