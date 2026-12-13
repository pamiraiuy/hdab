// Гонка play-запросов в локальном плеере: быстрый двойной клик (или spam
// prev/next) запускает два playIndex подряд, и установка нового audio.src
// обрывает play() первого с AbortError. Без генерационного токена catch
// устаревшего запроса исполнялся бы уже после свежего и затирал корректную
// кнопку и подзаголовок ложной ошибкой — музыка играет, а UI говорит
// «ошибка воспроизведения». Плеер вынесен в renderer-player.js: тест создаёт
// его с фейковым audio, чей play() отдаёт контролируемые промисы.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const playerSource = fs.readFileSync(path.join(root, 'src/renderer-player.js'), 'utf8');
const { nextTrackIndex, prevTrackIndex } = require(path.join(root, 'src/renderer-core.js'));

function abortError() {
  const error = new Error('The play() request was interrupted by a new load request.');
  error.name = 'AbortError';
  return error;
}

function fakeElement() {
  return {
    textContent: '',
    value: 0,
    hidden: false,
    title: '',
    listeners: new Map(),
    classList: { toggle() {} },
    setAttribute() {},
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
  };
}

// Каждый сценарий получает свежий контекст: токен генерации и pending-вызовы
// play() не должны течь между тестами.
function makeHarness() {
  const state = {
    tracks: [
      { id: 'a', name: 'A', url: 'file:///a.mp3' },
      { id: 'b', name: 'B', url: 'file:///b.mp3' }
    ],
    buttonStates: [],
    subtitles: [],
    errors: [],
    playBtnClick: null
  };
  const trackNameElement = { textContent: '' };
  const audio = {
    _src: '',
    paused: true,
    duration: 0,
    currentTime: 0,
    // Как в браузере: установка src запускает алгоритм загрузки и обрывает
    // ожидающий play() с AbortError. autoAbort=false отключает это, чтобы
    // смоделировать обрыв уже после успеха второго запроса.
    autoAbort: true,
    pending: [],
    set src(value) {
      audio._src = value;
      if (audio.autoAbort) {
        for (const call of audio.pending) {
          if (!call.settled) call.reject(abortError());
        }
      }
    },
    get src() { return audio._src; },
    play() {
      const call = { settled: false, resolve: null, reject: null };
      const promise = new Promise((resolve, reject) => {
        call.resolve = () => { if (!call.settled) { call.settled = true; resolve(); } };
        call.reject = error => { if (!call.settled) { call.settled = true; reject(error); } };
      });
      audio.pending.push(call);
      audio.paused = false;
      return promise;
    },
    pause() { audio.paused = true; },
    addEventListener() {}
  };

  const sandbox = {
    window: {},
    console: { error: (...args) => state.errors.push(args.map(String).join(' ')), warn() {}, info() {} }
  };
  vm.runInNewContext(playerSource, sandbox);

  let current = -1;
  const elements = {
    trackName: trackNameElement,
    prev: fakeElement(),
    next: fakeElement(),
    shuffle: fakeElement(),
    repeat: fakeElement(),
    repeatBadge: fakeElement(),
    seek: fakeElement(),
    currentTime: fakeElement(),
    duration: fakeElement()
  };
  const player = sandbox.window.hdabRendererPlayer.createPlayer({
    audio,
    playBtn: { addEventListener: (event, handler) => { if (event === 'click') state.playBtnClick = handler; } },
    controls: elements,
    t: key => key,
    fmt: seconds => String(seconds),
    nextTrackIndex,
    prevTrackIndex,
    visibleTracks: () => state.tracks,
    renderTracks: () => {},
    setPlayButtonState: playing => state.buttonStates.push(playing),
    setPlayerSubtitle: key => state.subtitles.push(key),
    getCurrent: () => current,
    setCurrent: value => { current = value; }
  });
  player.bindEvents();
  return {
    player,
    state,
    audio,
    trackNameElement,
    setCurrent: value => { current = value; }
  };
}

test('a superseded playIndex never overwrites the UI of the newer track (abort queued first)', async () => {
  const h = makeHarness();
  const first = h.player.playIndex(0);
  const second = h.player.playIndex(1);
  // src второго запроса уже оборвал play() первого; резолвим свежий запрос.
  assert.equal(h.audio.pending.length, 2);
  h.audio.pending[1].resolve();
  await Promise.all([first, second]);
  assert.equal(h.audio.src, 'file:///b.mp3');
  assert.equal(h.trackNameElement.textContent, 'B');
  assert.deepEqual(h.state.buttonStates, [true], 'only the fresh request may touch the button');
  assert.ok(!h.state.subtitles.includes('playbackFailed'), 'no false playback error');
  assert.equal(h.state.errors.length, 0, 'a benign AbortError must not reach the console');
});

test('a superseded playIndex never overwrites the UI even when its catch runs after the success', async () => {
  const h = makeHarness();
  h.audio.autoAbort = false; // обрыв первого запроса смоделируем вручную позже
  const first = h.player.playIndex(0);
  const second = h.player.playIndex(1);
  h.audio.pending[1].resolve();
  await second;
  assert.deepEqual(h.state.buttonStates, [true]);
  // Опасный порядок: catch первого исполняется уже после успеха второго.
  h.audio.pending[0].reject(abortError());
  await first;
  assert.deepEqual(h.state.buttonStates, [true], 'a stale catch must not reset the button while the new track plays');
  assert.ok(!h.state.subtitles.includes('playbackFailed'));
  assert.equal(h.state.errors.length, 0);
});

test('a genuine failure of the current play request still reports the error', async () => {
  const h = makeHarness();
  const pending = h.player.playIndex(0);
  const error = new Error('no supported source');
  error.name = 'NotSupportedError';
  h.audio.pending[0].reject(error);
  await pending;
  assert.deepEqual(h.state.buttonStates, [false]);
  assert.ok(h.state.subtitles.includes('noSupportedAudio'));
  assert.equal(h.state.errors.length, 1);
});

test('the play button ignores an AbortError from a concurrent track switch', async () => {
  const h = makeHarness();
  h.setCurrent(1);
  h.audio.paused = true;
  const click = h.state.playBtnClick();
  h.audio.pending[0].reject(abortError());
  await click;
  assert.deepEqual(h.state.buttonStates, [], 'AbortError from a new load is not a resume failure');
  assert.ok(!h.state.subtitles.includes('resumeFailed'));
  assert.equal(h.state.errors.length, 0);
});

test('the play button still reports a real resume failure', async () => {
  const h = makeHarness();
  h.setCurrent(1);
  h.audio.paused = true;
  const click = h.state.playBtnClick();
  h.audio.pending[0].reject(new Error('autoplay denied'));
  await click;
  assert.deepEqual(h.state.buttonStates, [false]);
  assert.ok(h.state.subtitles.includes('resumeFailed'));
  assert.equal(h.state.errors.length, 1);
});
