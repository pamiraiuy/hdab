// Перетаскивание файлов в библиотеку: оверлей «Отпустите файлы» должен
// гаснуть при любом уходе курсора, включая уход за пределы окна. Прежний
// счётчик глубины залипал, когда dragend не доходил до нашего обработчика
// (файл сброшен за окном приложения), и оверлей висел до следующего dragenter.
// Модуль библиотеки загружается напрямую, без вырезания срезов renderer.js.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const { createLibrary } = require(path.join(root, 'src/renderer-library.js'));

function harness() {
  class FakeElement {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.classes = new Set();
      this.listeners = new Map();
      this.textContent = '';
      this.disabled = false;
      this.value = '';
    }
    get classList() {
      const classes = this.classes;
      return {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name)
      };
    }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    contains(node) { return node === this || this.children.includes(node); }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    emit(type, event = {}) {
      for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
    }
  }

  const libraryPanel = new FakeElement('section');
  const childRow = new FakeElement('div');
  libraryPanel.appendChild(childRow);
  const outsider = new FakeElement('div');

  const imports = [];
  const windowListeners = [];
  const bridge = {
    // Импорт адресуется плейлисту: каждый плейлист — своя библиотека.
    importDroppedPlaylistFiles: (playlistId, files) => {
      imports.push({ playlistId, files: [...files] });
      return Promise.resolve({ files: [], errors: [] });
    },
    loadPlaylists: async () => ({ playlists: [{ id: 'pl-1', name: 'Плейлист', tracks: [] }] })
  };
  let current = -1;
  const noop = () => {};
  const library = createLibrary({
    audio: { pause: noop, removeAttribute: noop, load: noop },
    list: new FakeElement('div'),
    libraryPanel,
    playlistsBar: new FakeElement('div'),
    libraryTitle: new FakeElement('div'),
    createPlaylistButton: new FakeElement('button'),
    renamePlaylistButton: new FakeElement('button'),
    addFilesButton: new FakeElement('button'),
    trackName: new FakeElement('div'),
    bridge,
    t: key => key,
    i18n: { runtimeMessage: message => message },
    escapeHtml: value => String(value ?? ''),
    toFileUrl: filePath => 'file:///' + filePath,
    documentRef: { createElement: tag => new FakeElement(tag) },
    showAppPrompt: async () => false,
    showAppDialog: async () => true,
    showAppAlert: async () => {},
    renderSection: noop,
    setPlayButtonState: noop,
    setPlayerSubtitle: noop,
    getCurrent: () => current,
    setCurrent: value => { current = value; },
    playIndex: async () => {},
    waitForReady: () => Promise.resolve(),
    windowRef: { addEventListener: (type, handler) => windowListeners.push({ type, handler }) },
    initialPlaylists: [{ id: 'pl-1', name: 'Плейлист', tracks: [] }]
  });
  library.selectPlaylist('pl-1');
  library.bindEvents();

  const fileDrag = () => ({
    dataTransfer: { types: ['Files'], dropEffect: '', files: [] },
    preventDefault() {},
    stopPropagation() {},
    relatedTarget: null
  });

  return {
    libraryPanel,
    childRow,
    outsider,
    imports,
    windowListeners,
    overlayActive: () => libraryPanel.classes.has('drag-over'),
    depth: () => library.libraryDragDepth,
    fireDragEnd: () => {
      const listener = windowListeners.find(entry => entry.type === 'dragend');
      assert.ok(listener, 'the global dragend listener must be registered');
      listener.handler({});
    },
    fileDrag
  };
}

test('entering with files shows the drop overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  assert.equal(h.overlayActive(), true);
  assert.equal(h.depth(), 1);
});

test('a drag without files never shows the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', { dataTransfer: { types: ['text/plain'] }, preventDefault() {} });
  assert.equal(h.overlayActive(), false);
  h.libraryPanel.emit('dragover', { dataTransfer: { types: ['text/plain'] }, preventDefault() {} });
  assert.equal(h.overlayActive(), false);
});

test('moving the cursor to a child keeps the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('dragleave', Object.assign(h.fileDrag(), { relatedTarget: h.childRow }));
  assert.equal(h.overlayActive(), true, 'a child is still inside the panel');
});

test('leaving the panel clears the overlay and the depth', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('dragleave', Object.assign(h.fileDrag(), { relatedTarget: h.outsider }));
  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
});

test('a cursor that leaves the document clears the overlay too', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  // Уход за пределы окна: relatedTarget === null. Именно этот случай залипал,
  // потому что dragend доходил до источника вне нашего документа.
  h.libraryPanel.emit('dragleave', h.fileDrag());
  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
});

test('dropping files imports them and clears the overlay', async () => {
  const h = harness();
  const dropped = [{ name: 'song.mp3' }, { name: 'clip.mp4' }];
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('drop', Object.assign(h.fileDrag(), { dataTransfer: { types: ['Files'], files: dropped } }));

  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.imports.length, 1);
  assert.equal(h.imports[0].playlistId, 'pl-1', 'dropped files land in the selected playlist');
  assert.deepEqual(h.imports[0].files, dropped);
});

test('an empty drop neither imports nor leaves the overlay', async () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.libraryPanel.emit('drop', h.fileDrag());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.imports.length, 0);
  assert.equal(h.overlayActive(), false);
});

test('a dragend anywhere resets the overlay', () => {
  const h = harness();
  h.libraryPanel.emit('dragenter', h.fileDrag());
  h.fireDragEnd();
  assert.equal(h.overlayActive(), false);
  assert.equal(h.depth(), 0);
});
