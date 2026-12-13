// Интерфейс плейлистов: каждый плейлист — самостоятельная библиотека, общего
// пула «Все треки» нет. Логика вырезана из renderer.js одним блоком и работает
// против фейкового DOM и фейкового моста: ни один настоящий вызов в базу не
// уходит.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const { createLibrary } = require(path.join(root, 'src/renderer-library.js'));

class FakeElement {
  constructor(tag, id) {
    this.tagName = tag;
    this.id = id || '';
    this.children = [];
    this.classes = new Set();
    this.listeners = new Map();
    this.attributes = new Map();
    this.dataset = {};
    this.hidden = false;
    this.value = '';
    this.type = '';
    this.title = '';
    this.style = {};
    this.rect = { top: 100, left: 50, right: 90, bottom: 130, width: 40, height: 30 };
    this.focused = 0;
    this._text = '';
  }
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
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  // Текст собирается из детей: подпись чипа живёт в span.
  // Собственный текст — у листьев, которым прямая запись и нужна.
  get textContent() {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text;
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { this.removed = true; }
  contains(node) {
    if (node === this) return true;
    return this.children.some(child => child.contains ? child.contains(node) : false);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  emit(type, event = {}) {
    for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  insertAdjacentHTML() {}
  getBoundingClientRect() { return this.rect; }
  focus() { this.focused += 1; }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find ? child.find(predicate) : null;
      if (found) return found;
    }
    return null;
  }
}

function playlistFixture(id, name, tracks = []) {
  return { id, name, createdAt: '2026-01-01T00:00:00.000Z', tracks, trackCount: tracks.length };
}

function trackFixture(id, name) {
  return { id, name, sourcePath: `/src/${id}.mp3`, path: `C:/music/${id}.mp3`, extractedFromVideo: false, managedFile: false, createdAt: '2026-01-01T00:00:00.000Z', available: true };
}

function harness({ playlists: initialPlaylists = [] } = {}) {
  const registry = new Map();
  const element = id => {
    if (!registry.has(id)) {
      const node = new FakeElement(id === 'create-playlist' ? 'button' : 'div', id);
      // Класс кнопки создания живёт в разметке: рендерер только переносит
      // элемент в конец строки, поэтому песочница знает его заранее.
      if (id === 'create-playlist') node.classes.add('playlist-create');
      registry.set(id, node);
    }
    return registry.get(id);
  };
  const created = [];
  const documentStub = {
    getElementById: element,
    createElement: tag => {
      const node = new FakeElement(tag);
      created.push(node);
      return node;
    },
    addEventListener() {}
  };

  const bridgeCalls = {
    createPlaylist: [],
    renamePlaylist: [],
    deletePlaylist: [],
    removePlaylistTrack: [],
    reorderPlaylistTracks: [],
    setPlaylistTracks: []
  };
  const alerts = [];
  const renders = [];
  const subtitles = [];
  const bridge = {
    loadPlaylists: async () => ({ ok: true, playlists: initialPlaylists }),
    createPlaylist: async name => {
      bridgeCalls.createPlaylist.push(name);
      return { id: `pl-${bridgeCalls.createPlaylist.length}`, name, createdAt: 'now', tracks: [], trackCount: 0 };
    },
    renamePlaylist: async (playlistId, name) => {
      bridgeCalls.renamePlaylist.push({ playlistId, name });
      return { ok: true, id: playlistId, name };
    },
    deletePlaylist: async playlistId => {
      bridgeCalls.deletePlaylist.push(playlistId);
      return { ok: true, removed: true, removedTracks: 0 };
    },
    removePlaylistTrack: async (playlistId, trackId) => {
      bridgeCalls.removePlaylistTrack.push({ playlistId, trackId });
      return { ok: true, removed: true };
    },
    reorderPlaylistTracks: async (playlistId, orderedIds) => {
      bridgeCalls.reorderPlaylistTracks.push({ playlistId, orderedIds: [...orderedIds] });
      return { ok: true, order: [...orderedIds] };
    },
    onImportProgress() {}
  };

  let current = 0;
  const prompts = [];
  const messages = [];
  const dialogs = {
    prompt: async () => false,
    confirm: async () => true
  };
  let library = null;
  library = createLibrary({
    audio: { pause() {}, removeAttribute() {}, load() {} },
    list: element('track-list'),
    libraryPanel: element('local-panel'),
    playlistsBar: element('playlists-bar'),
    libraryTitle: element('library-title'),
    createPlaylistButton: element('create-playlist'),
    renamePlaylistButton: element('rename-playlist'),
    addFilesButton: element('add-files'),
    trackName: element('track-name'),
    bridge,
    t: key => key,
    i18n: { runtimeMessage: message => message },
    escapeHtml: value => String(value ?? ''),
    toFileUrl: filePath => 'file:///' + filePath,
    documentRef: documentStub,
    showAppPrompt: options => dialogs.prompt(options),
    showAppDialog: options => dialogs.confirm(options),
    showAppAlert: async message => { alerts.push(message()); },
    renderSection: name => {
      if (name === 'library') library?.render();
      renders.push(1);
    },
    setPlayButtonState: () => {},
    setPlayerSubtitle: key => { subtitles.push(key); },
    getCurrent: () => current,
    setCurrent: value => { current = value; },
    playIndex: async () => {},
    waitForReady: () => Promise.resolve(),
    windowRef: { addEventListener() {} },
    initialPlaylists
  });
  library.bindEvents();
  const context = { window: { hdab: bridge } };
  Object.defineProperty(context, 'playlists', { get: () => library.playlists });
  Object.defineProperty(context, 'activePlaylistId', { get: () => library.activePlaylistId });

  return {
    library,
    context,
    bridge,
    dialogs,
    prompts,
    messages,
    element,
    created,
    alerts,
    renders,
    subtitles,
    bridgeCalls,
    setCurrent: value => { current = value; },
    api: () => ({
      select: id => library.selectPlaylist(id),
      create: () => library.createPlaylistWithPrompt(),
      rename: () => library.renameActivePlaylist(),
      remove: id => library.deletePlaylistById(id),
      removeTrack: id => library.removeTrackById(id),
      restore: options => library.restoreLibrary(options)
    }),
    playlistsBar: () => element('playlists-bar'),
    libraryTitle: () => element('library-title'),
    renameButton: () => element('rename-playlist'),
    importButton: () => element('add-files'),
    chips: () => [...element('playlists-bar').children].filter(node => node.classes.has('playlist-chip')),
    barChildren: () => [...element('playlists-bar').children],
    renderPlaylists: () => library.renderPlaylists(),
    runImport: (action, key) => library.runMediaImport(action, key),
    activePlaylistId: () => library.activePlaylistId,
    current: () => current
  };
}

test('an empty library invites a playlist instead of a track list', () => {
  const h = harness({ playlists: [] });
  h.renderPlaylists();

  // Строка чипов пуста — только кнопка создания: надпись-подсказка была шумом.
  assert.equal(h.chips().length, 0, 'no playlists means no chips');
  assert.equal(h.barChildren().length, 1, 'the create button is the only row content');
  assert.equal(h.barChildren()[0].id, 'create-playlist', 'the create button stays available');
  // Заголовок панели постоянный; пустые состояния — в самом списке треков.
  assert.equal(h.libraryTitle().textContent, 'playlistsHeading');
  assert.equal(h.importButton().disabled, true, 'import needs a selected playlist');
  assert.equal(h.importButton().title, 'importNeedsPlaylist');
  assert.equal(h.renameButton().hidden, true);
});

test('the create button rides the chips row like the browser new-tab button', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')])]
  });
  h.renderPlaylists();
  // Кнопка создания — последний ребёнок строки: replaceChildren её снимает,
  // поэтому renderPlaylists обязан вернуть её на место.
  const children = h.barChildren();
  assert.equal(children.length, 2, 'one chip and the create button');
  assert.equal(children[1].id, 'create-playlist', 'the create button closes the row');
  assert.equal(children[1].classes.has('playlist-create'), true);
});

test('the playlists bar draws one chip per playlist without a track-count badge', () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')]),
      playlistFixture('pl-2', 'Альбом', [])
    ]
  });
  h.renderPlaylists();

  const chips = h.chips();
  assert.equal(chips.length, 2, 'no All-tracks chip: every playlist is its own library');
  assert.equal(chips[0].dataset.playlistChip, 'pl-1');
  const select = chips[0].children.find(child => child.dataset.playlistSelect === 'pl-1');
  assert.ok(select, 'the chip exposes a select button');
  // Класс кнопке обязателен: без него Chromium рисует ей свой фон кнопки,
  // и имя плейлиста оказывается на системном прямоугольнике («белый фон»).
  assert.equal(select.className, 'playlist-chip-select', 'the select button must carry its class');
  assert.equal(select.textContent, 'Вечернее', 'the chip shows only the playlist name');
  assert.ok(
    !select.children.some(child => child.className === 'playlist-chip-count'),
    'the chip carries no track-count badge'
  );
  const remove = chips[0].children.find(child => child.dataset.removePlaylist === 'pl-1');
  assert.ok(remove, 'the chip exposes a remove button');
});

test('playlists without an open one ask to pick one', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [])]
  });
  h.renderPlaylists();

  // Чипы видны, значит «Плейлистов нет» — ложь: панель зовёт выбрать чип.
  assert.equal(h.chips().length, 1);
  assert.equal(h.libraryTitle().textContent, 'playlistsHeading', 'the heading stays constant');
  assert.equal(h.importButton().disabled, true, 'import still needs an explicit playlist');
});

test('restoring opens the first playlist instead of claiming there are none', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')]),
      playlistFixture('pl-2', 'Альбом', [])
    ]
  });
  await h.api().restore({ selectFirst: true });

  assert.equal(h.activePlaylistId(), 'pl-1', 'the first library opens on startup');
  assert.equal(h.libraryTitle().textContent, 'playlistsHeading', 'the heading does not name the open playlist');
  assert.equal(h.chips()[0].classes.has('active'), true);
});

test('restoring keeps an already open playlist', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', []),
      playlistFixture('pl-2', 'Альбом', [])
    ]
  });
  h.api().select('pl-2');
  await h.api().restore({ selectFirst: true });

  assert.equal(h.activePlaylistId(), 'pl-2', 'an explicit choice is not overridden');
  assert.equal(h.libraryTitle().textContent, 'playlistsHeading');
});

test('restoring re-finds the playing track by id when the stored order differs', async () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')])]
  });
  h.api().select('pl-1');
  h.setCurrent(1); // играет t2
  // База вернула исходный порядок после неудачной перестановки: t2 снова первый.
  h.bridge.loadPlaylists = async () => ({
    ok: true,
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t2'), trackFixture('t1')])]
  });
  await h.api().restore();

  assert.deepEqual(h.context.playlists[0].tracks.map(track => track.id), ['t2', 't1']);
  assert.equal(h.current(), 0, 'the playing track follows its id, not the stale index');
});

test('restoring clears the playing index when the track is gone', async () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')])]
  });
  h.api().select('pl-1');
  h.setCurrent(1); // играет t2
  h.bridge.loadPlaylists = async () => ({
    ok: true,
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')])]
  });
  await h.api().restore();

  assert.equal(h.current(), -1, 'a vanished playing track leaves no selection');
});

test('the selected playlist enables the import while the heading stays constant', () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')])]
  });
  h.api().select('pl-1');

  assert.equal(h.activePlaylistId(), 'pl-1');
  assert.equal(h.libraryTitle().textContent, 'playlistsHeading', 'the heading does not follow the open playlist');
  assert.equal(h.renameButton().hidden, false);
  assert.equal(h.importButton().disabled, false, 'a selected playlist accepts imports');
  assert.equal(h.chips()[0].classes.has('active'), true);
});

test('selecting a playlist keeps the playing track selected', () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')]),
      playlistFixture('pl-2', 'Альбом', [trackFixture('t2'), trackFixture('t3')])
    ]
  });
  h.api().select('pl-1');
  h.setCurrent(1); // играет второй трек первой библиотеки
  h.api().select('pl-2');
  assert.equal(h.current(), 0, 'the playing track follows itself into the other library');

  h.api().select(null);
  assert.equal(h.activePlaylistId(), null, 'deselecting hides the player view');
  assert.equal(h.current(), -1);
});

test('creating a playlist names it, selects it and imports into it later', async () => {
  const h = harness({ playlists: [] });
  h.dialogs.prompt = async () => 'Вечернее';
  await h.api().create();
  assert.deepEqual(h.bridgeCalls.createPlaylist, ['Вечернее']);
  assert.equal(h.activePlaylistId(), 'pl-1', 'the new playlist opens immediately');
  assert.equal(h.importButton().disabled, false);
});

test('a cancelled name creates nothing', async () => {
  const h = harness({ playlists: [] });
  await h.api().create();
  assert.deepEqual(h.bridgeCalls.createPlaylist, []);
  assert.equal(h.activePlaylistId(), null);
});

test('a failed creation reports the error', async () => {
  const h = harness({ playlists: [] });
  h.bridge.createPlaylist = async () => { throw new Error('база недоступна'); };
  h.dialogs.prompt = async () => 'Вечернее';
  await h.api().create();
  assert.deepEqual(h.alerts, ['playlistCreateFailed']);
  assert.equal(h.context.playlists.length, 0);
});

test('renaming sends the current name to the prompt and updates the view', async () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')])] });
  h.api().select('pl-1');
  h.dialogs.prompt = async options => { h.prompts.push(options); return 'Новое имя'; };
  await h.api().rename();
  assert.equal(h.prompts[0].titleKey, 'playlistRenameTitle');
  assert.equal(h.prompts[0].value, 'Вечернее', 'the prompt pre-fills the current name');
  assert.deepEqual(h.bridgeCalls.renamePlaylist, [{ playlistId: 'pl-1', name: 'Новое имя' }]);
  assert.equal(h.context.playlists[0].name, 'Новое имя');
  assert.equal(h.libraryTitle().textContent, 'playlistsHeading', 'renaming does not touch the constant heading');
});

test('deleting asks with the track count and then removes the playlist', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')]),
      playlistFixture('pl-2', 'Альбом', [])
    ]
  });
  h.api().select('pl-2');
  // Отказ оставляет всё на месте.
  h.dialogs.confirm = async () => false;
  await h.api().remove('pl-2');
  assert.deepEqual(h.bridgeCalls.deletePlaylist, [], 'a cancelled deletion reaches no bridge');

  // Подтверждение несёт счётчик треков: удаление забирает свою библиотеку.
  h.dialogs.confirm = async options => { h.messages.push(options.message()); return true; };
  await h.api().remove('pl-1');
  assert.equal(h.messages[0], 'confirmDeletePlaylist');
  assert.deepEqual(h.bridgeCalls.deletePlaylist, ['pl-1']);
  assert.deepEqual(h.context.playlists.map(playlist => playlist.id), ['pl-2']);
  assert.equal(h.activePlaylistId(), 'pl-2', 'deleting another playlist keeps the open one');
});

test('a second click on the playlist close button does not start another deletion', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')]),
      playlistFixture('pl-2', 'Альбом', [])
    ]
  });
  const first = h.api().remove('pl-1');
  const second = h.api().remove('pl-1');
  await Promise.all([first, second]);

  assert.deepEqual(h.bridgeCalls.deletePlaylist, ['pl-1'], 'one deletion reaches the database');
  assert.deepEqual(h.alerts, [], 'the duplicate click is silent, not an error');
  assert.deepEqual(h.context.playlists.map(playlist => playlist.id), ['pl-2']);
});

test('a second click on a track remove button does not start another removal', async () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')])]
  });
  h.api().select('pl-1');
  const first = h.api().removeTrack('t1');
  const second = h.api().removeTrack('t1');
  await Promise.all([first, second]);

  assert.deepEqual(h.bridgeCalls.removePlaylistTrack, [{ playlistId: 'pl-1', trackId: 't1' }]);
  assert.deepEqual(h.alerts, [], 'the duplicate click is silent, not an error');
  assert.deepEqual(h.context.playlists[0].tracks.map(track => track.id), ['t2']);
});

test('deleting the open playlist stops the playback of its tracks', async () => {
  const h = harness({ playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')])] });
  h.api().select('pl-1');
  h.dialogs.confirm = async () => true;
  await h.api().remove('pl-1');
  assert.equal(h.activePlaylistId(), null);
  assert.equal(h.current(), -1, 'nothing keeps playing from a deleted library');
});

test('removing the current track after the confirmation dialog follows its playback state', async () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')])]
  });
  h.api().select('pl-1');
  h.setCurrent(0);
  let confirmRemoval;
  h.dialogs.confirm = () => new Promise(resolve => { confirmRemoval = resolve; });
  const removal = h.api().removeTrack('t2');
  h.setCurrent(1);
  confirmRemoval(true);
  await removal;

  assert.deepEqual(h.context.playlists[0].tracks.map(track => track.id), ['t1']);
  assert.equal(h.current(), -1, 'deleting the now-current track clears the selection');
});

test('two removals in flight keep the playing track selected by id', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [
        trackFixture('t1'), trackFixture('t2'), trackFixture('t3')
      ])
    ]
  });
  h.api().select('pl-1');
  h.setCurrent(2); // играет t3, обе строки выше него

  // Оба подтверждения приходят до ответа базы: индексы, посчитанные до
  // фактического удаления, после первой записи уже врут.
  const pending = new Map();
  h.bridge.removePlaylistTrack = (playlistId, trackId) => new Promise(resolve => {
    pending.set(trackId, () => resolve({ ok: true, removed: true }));
  });
  const first = h.api().removeTrack('t1');
  const second = h.api().removeTrack('t2');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...pending.keys()], ['t1', 't2'], 'both removals wait for the database');

  pending.get('t1')();
  await first;
  pending.get('t2')();
  await second;

  assert.deepEqual(h.context.playlists[0].tracks.map(track => track.id), ['t3']);
  assert.equal(h.current(), 0, 'the playing track follows its id to the new index');
});

test('a removal completed after switching playlists does not redraw the active playlist', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [trackFixture('t1'), trackFixture('t2')]),
      playlistFixture('pl-2', 'Альбом', [trackFixture('t3')])
    ]
  });
  h.api().select('pl-1');
  let release;
  h.bridge.removePlaylistTrack = () => new Promise(resolve => {
    release = () => resolve({ ok: true, removed: true });
  });

  const removal = h.api().removeTrack('t1');
  await new Promise(resolve => setImmediate(resolve));
  h.api().select('pl-2');
  h.setCurrent(0);
  release();
  await removal;

  assert.deepEqual(h.context.playlists[0].tracks.map(track => track.id), ['t2']);
  assert.deepEqual(h.context.playlists[1].tracks.map(track => track.id), ['t3']);
  assert.equal(h.activePlaylistId(), 'pl-2');
  assert.equal(h.current(), 0, 'the active playlist selection is not overwritten by the old response');
});

test('a selection made while a removal is in flight survives it', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'Вечернее', [
        trackFixture('t1'), trackFixture('t2'), trackFixture('t3')
      ])
    ]
  });
  h.api().select('pl-1');
  h.setCurrent(0); // играет t1, его и удаляем
  let release;
  h.bridge.removePlaylistTrack = () => new Promise(resolve => {
    release = () => resolve({ ok: true, removed: true });
  });
  const removal = h.api().removeTrack('t1');
  await new Promise(resolve => setImmediate(resolve));

  // Пока база не ответила, пользователь выбирает t3: индекс ещё посчитан по
  // старому составу с удаляемой строкой.
  h.setCurrent(2);
  release();
  await removal;

  assert.deepEqual(h.context.playlists[0].tracks.map(track => track.id), ['t2', 't3']);
  assert.equal(h.current(), 1, 'the newly selected track keeps its selection');
});

test('a running import cannot start twice and stays disabled across a redraw', async () => {
  const h = harness({
    playlists: [playlistFixture('pl-1', 'Вечернее', [trackFixture('t1')])]
  });
  h.api().select('pl-1');
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let calls = 0;

  const first = h.runImport(() => {
    calls += 1;
    return pending;
  }, 'chooseFiles');
  // renderPlaylists() вызывается во время импорта после добавления файлов и
  // раньше включал кнопку по одному лишь наличию плейлиста.
  h.renderPlaylists();
  assert.equal(h.importButton().disabled, true, 'a redraw keeps the busy import disabled');

  await h.runImport(() => {
    calls += 1;
    return Promise.resolve({ files: [] });
  }, 'chooseFiles');
  assert.equal(calls, 1, 'a second import is ignored while the first runs');

  release({ files: [] });
  await first;
  assert.equal(h.importButton().disabled, false, 'the selected playlist re-enables import');
});

test('an import result is applied to the playlist selected when the import started', async () => {
  const h = harness({
    playlists: [
      playlistFixture('pl-1', 'First', [trackFixture('t1')]),
      playlistFixture('pl-2', 'Second', [trackFixture('t2')])
    ]
  });
  h.api().select('pl-1');
  let resolveImport;
  const pending = new Promise(resolve => { resolveImport = resolve; });
  const actionIds = [];
  const importing = h.runImport(playlistId => {
    actionIds.push(playlistId);
    return pending;
  }, 'chooseFiles');
  h.api().select('pl-2');
  resolveImport({ files: [{ id: 'new', name: 'New', path: 'new.mp3' }] });
  await importing;

  assert.deepEqual(actionIds, ['pl-1']);
  assert.deepEqual(h.library.playlists[0].tracks.map(track => track.id), ['t1', 'new']);
  assert.deepEqual(h.library.playlists[1].tracks.map(track => track.id), ['t2']);
  assert.equal(h.activePlaylistId(), 'pl-2', 'the user selection made while import was pending is preserved');
});

test('a finished import without a playlist leaves the button disabled', async () => {
  const h = harness({ playlists: [] });
  await h.runImport(
    () => Promise.resolve({ files: [], errors: ['Плейлист не найден.'] }),
    'chooseFiles'
  );

  assert.equal(h.importButton().disabled, true, 'import still needs a selected playlist');
  assert.equal(h.importButton().title, 'importNeedsPlaylist');
  assert.equal(h.alerts.length, 1, 'the failed import is surfaced');
});
