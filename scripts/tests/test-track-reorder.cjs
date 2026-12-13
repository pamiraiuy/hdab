'use strict';
// Покрывает перетаскивание треков внутри плейлиста: вычисление места вставки и
// переход играющего трека за собой. Ловит регрессию, при которой трек,
// поднятый вверх, вставал на строку выше места броска: индекс цели нужно
// искать уже после удаления перемещаемого элемента. Вид теперь один —
// треки выбранного плейлиста, поэтому порядок всегда пишется в него.
// Модуль библиотеки загружается напрямую, без вырезания срезов renderer.js.
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const { createLibrary } = require(path.join(root, 'src/renderer-library.js'));

const tracks = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
  { id: 'c', name: 'C' },
  { id: 'd', name: 'D' },
  { id: 'e', name: 'E' }
];
const savedOrders = [];
const restoreCalls = [];
const reorderResolvers = [];
let deferReorders = false;
// Вид списка — треки активного плейлиста: общий пул («Все треки») убран.
const playlist = { id: 'pl-1', name: 'Плейлист', tracks: tracks.slice() };

const bridge = {
  reorderPlaylistTracks: (playlistId, orderedIds) => {
    savedOrders.push({ playlistId, orderedIds: orderedIds.slice() });
    if (deferReorders) return new Promise(resolve => reorderResolvers.push(() => resolve({ ok: true, order: orderedIds.slice() })));
    return Promise.resolve({ ok: true, order: orderedIds.slice() });
  },
  loadPlaylists: async () => {
    restoreCalls.push(true);
    return { ok: true, playlists: [playlist] };
  }
};
let current = 0;
const noop = () => {};
const library = createLibrary({
  audio: { pause: noop, removeAttribute: noop, load: noop },
  list: { innerHTML: '' },
  libraryPanel: { addEventListener: noop, classList: { add: noop, remove: noop }, contains: () => false },
  playlistsBar: { addEventListener: noop },
  libraryTitle: { textContent: '' },
  createPlaylistButton: { addEventListener: noop },
  renamePlaylistButton: { addEventListener: noop },
  addFilesButton: { addEventListener: noop, textContent: '' },
  trackName: { textContent: '' },
  bridge,
  t: key => key,
  i18n: { runtimeMessage: message => message },
  escapeHtml: value => String(value ?? ''),
  toFileUrl: filePath => 'file:///' + filePath,
  documentRef: { createElement: () => ({ dataset: {}, setAttribute() {}, append() {}, insertAdjacentHTML() {} }) },
  showAppPrompt: async () => false,
  showAppDialog: async () => true,
  showAppAlert: async () => {},
  renderSection: () => {},
  setPlayButtonState: noop,
  setPlayerSubtitle: noop,
  getCurrent: () => current,
  setCurrent: value => { current = value; },
  playIndex: async () => {},
  waitForReady: () => Promise.resolve(),
  windowRef: { addEventListener: noop },
  initialPlaylists: [playlist]
});
library.selectPlaylist('pl-1');

// Каждый случай начинает с канонического порядка: reorderTracks мутирует
// общий массив на месте, без сброса второй случай считал бы от первого.
const canonical = ['a', 'b', 'c', 'd', 'e'];
function resetTracks() {
  playlist.tracks.length = 0;
  for (const id of canonical) playlist.tracks.push({ id, name: id.toUpperCase() });
}

async function moveTo(fromIndex, toIndex, placeAfter, expected, description) {
  resetTracks();
  await library.reorderTracks(fromIndex, toIndex, placeAfter);
  assert.deepEqual(playlist.tracks.map(track => track.id), expected, description);
}

async function main() {
  // Вниз: маркер под/над целью — результат тот же, что и раньше.
  await moveTo(0, 2, true, ['b', 'c', 'a', 'd', 'e'], 'downward drop after the target row');
  await moveTo(0, 2, false, ['b', 'a', 'c', 'd', 'e'], 'downward drop before the target row');
  await moveTo(0, 4, true, ['b', 'c', 'd', 'e', 'a'], 'downward drop after the last row');
  await moveTo(0, 4, false, ['b', 'c', 'd', 'a', 'e'], 'downward drop before the last row');

  // Вверх: именно здесь старая формула ставила трек на строку выше броска.
  await moveTo(4, 1, false, ['a', 'e', 'b', 'c', 'd'], 'upward drop before the target row');
  await moveTo(4, 1, true, ['a', 'b', 'e', 'c', 'd'], 'upward drop after the target row');
  await moveTo(4, 0, false, ['e', 'a', 'b', 'c', 'd'], 'upward drop before the first row');
  await moveTo(4, 0, true, ['a', 'e', 'b', 'c', 'd'], 'upward drop after the first row');
  await moveTo(2, 0, false, ['c', 'a', 'b', 'd', 'e'], 'drop onto the top edge');

  // Играющий трек идёт за собой: current пересчитан по id переносимого.
  resetTracks();
  current = playlist.tracks.findIndex(track => track.id === 'c');
  const movedId = playlist.tracks[2].id;
  await library.reorderTracks(2, 0, false);
  assert.equal(playlist.tracks[current].id, movedId, 'the playing track follows itself across a reorder');

  // Перенос другого трека не делает его играющим: подсветка и next/prev
  // остаются на треке, который реально звучит, даже если он сдвинулся.
  resetTracks();
  current = playlist.tracks.findIndex(track => track.id === 'a'); // играет a
  await library.reorderTracks(2, 0, false); // c встаёт первым, a уезжает на вторую строку
  assert.equal(playlist.tracks[current].id, 'a', 'reordering another track keeps the playing selection');
  assert.equal(current, 1, 'the playing index follows its track after the shift');

  // Пустой список и выезд за границы не ломают модель и не пишут в базу.
  resetTracks();
  const savedBefore = savedOrders.length;
  await library.reorderTracks(0, 0, true);
  await library.reorderTracks(-1, 2, true);
  await library.reorderTracks(2, 99, false);
  await library.reorderTracks(99, 0, true);
  assert.equal(savedOrders.length, savedBefore, 'a no-op reorder must not touch the database');

  // База получает ровно тот порядок, что показан в списке, и адрес плейлиста.
  resetTracks();
  await library.reorderTracks(0, 3, true);
  const written = savedOrders[savedOrders.length - 1];
  assert.equal(written.playlistId, 'pl-1');
  assert.deepEqual(written.orderedIds, playlist.tracks.map(track => track.id),
    'the persisted order matches the rendered order');

  // Быстрые перемещения сохраняются последовательно: последний снимок порядка
  // остаётся в базе, даже если первый IPC-запрос завершился бы позже.
  resetTracks();
  deferReorders = true;
  const firstReorder = library.reorderTracks(0, 2, true);
  const secondReorder = library.reorderTracks(4, 1, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reorderResolvers.length, 1, 'the second write waits for the first write');
  reorderResolvers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reorderResolvers.length, 1, 'the latest write starts after the earlier write settles');
  reorderResolvers.shift()();
  await Promise.all([firstReorder, secondReorder]);
  deferReorders = false;
  assert.deepEqual(savedOrders.slice(-2).map(item => item.orderedIds), [
    ['b', 'c', 'a', 'd', 'e'],
    ['b', 'e', 'c', 'a', 'd']
  ]);

  // Сбой записи возвращает вид из базы, а не оставляет модель.
  resetTracks();
  const restoreBefore = restoreCalls.length;
  const realReorder = bridge.reorderPlaylistTracks;
  bridge.reorderPlaylistTracks = async () => { throw new Error('сбой записи'); };
  await library.reorderTracks(0, 1, true);
  assert.equal(restoreCalls.length, restoreBefore + 1, 'a failed write restores from the database');
  bridge.reorderPlaylistTracks = realReorder;

  console.log('Track reorder test passed: insertion point, playing track, no-op guards and the playlist write.');
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
