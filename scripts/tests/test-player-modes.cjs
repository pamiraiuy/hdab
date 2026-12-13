// Режимы очереди локального плеера: shuffle и repeat. Логика вынесена в чистые
// функции nextTrackIndex/prevTrackIndex, чтобы движок и тест делили одну
// реализацию; здесь фиксируются границы списка, режимы повтора и
// детерминированный шаффл (случайность инжектируется).
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
// Чистые функции импортируются напрямую: срез renderer.js больше не нужен.
const { nextTrackIndex, prevTrackIndex } = require(path.join(root, 'src/renderer-core.js'));

// --- nextTrackIndex: линейный порядок -------------------------------------

test('linear order advances one track and stops at the end with repeat off', () => {
  assert.equal(nextTrackIndex(0, 3, { repeat: 'off' }), 1);
  assert.equal(nextTrackIndex(1, 3, { repeat: 'off' }), 2);
  assert.equal(nextTrackIndex(2, 3, { repeat: 'off' }), -1);
});

test('repeat all wraps from the last track back to the first', () => {
  assert.equal(nextTrackIndex(2, 3, { repeat: 'all' }), 0);
  assert.equal(nextTrackIndex(0, 3, { repeat: 'all' }), 1);
});

test('repeat one keeps the linear behaviour for manual skip', () => {
  assert.equal(nextTrackIndex(0, 3, { repeat: 'one' }), 1);
  assert.equal(nextTrackIndex(2, 3, { repeat: 'one' }), -1, 'manual skip at the end is a no-op');
});

test('an empty list has no next track; an untouched player starts at 0', () => {
  assert.equal(nextTrackIndex(0, 0, { repeat: 'all' }), -1);
  assert.equal(nextTrackIndex(-1, 3), 0);
});

// --- nextTrackIndex: shuffle ------------------------------------------------

test('shuffle never returns the current track', () => {
  for (const current of [0, 1, 2, 3]) {
    for (const roll of [0, 0.25, 0.5, 0.75, 0.9999]) {
      const next = nextTrackIndex(current, 4, { shuffle: true, random: () => roll });
      assert.notEqual(next, current, `current=${current} roll=${roll}`);
      assert.ok(next >= 0 && next < 4);
    }
  }
});

test('shuffle picks the neighbour deterministic with a pinned random source', () => {
  // offset = 1 + floor(random() * (length - 1)); random() = 0 => следующий трек +1 (mod N)
  assert.equal(nextTrackIndex(0, 4, { shuffle: true, random: () => 0 }), 1);
  assert.equal(nextTrackIndex(3, 4, { shuffle: true, random: () => 0 }), 0);
  // random() ≈ 1 => offset = length - 1 => предыдущий трек по кругу
  assert.equal(nextTrackIndex(1, 4, { shuffle: true, random: () => 0.9999 }), 0);
});

test('shuffle with a single track falls back to the repeat rule', () => {
  // Единственный трек: shuffle нечего перемешивать — повтор работает как обычно.
  assert.equal(nextTrackIndex(0, 1, { shuffle: true, random: () => 0.5, repeat: 'off' }), -1);
  assert.equal(nextTrackIndex(0, 1, { shuffle: true, random: () => 0.5, repeat: 'all' }), 0);
});

test('shuffle with repeat all wraps at the end of the list', () => {
  assert.equal(nextTrackIndex(2, 3, { shuffle: true, repeat: 'all', random: () => 0.9999 }), 1);
});

// --- prevTrackIndex ---------------------------------------------------------

test('prev goes back one track and clamps at the start', () => {
  assert.equal(prevTrackIndex(2, 3), 1);
  assert.equal(prevTrackIndex(1, 3), 0);
  assert.equal(prevTrackIndex(0, 3), 0);
});

test('prev wraps to the end only with repeat all', () => {
  assert.equal(prevTrackIndex(0, 3, 'all'), 2);
  assert.equal(prevTrackIndex(0, 3, 'one'), 0);
  assert.equal(prevTrackIndex(0, 3, 'off'), 0);
});

test('prev in an empty list is a no-op', () => {
  assert.equal(prevTrackIndex(0, 0), -1);
});
