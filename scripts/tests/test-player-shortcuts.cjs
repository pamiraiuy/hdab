// Волна 2: глобальные горячие клавиши плеера и Media Session
// (медиаклавиши ОС). Чистые правила проверяются напрямую:
// resolvePlaybackShortcut импортируется из src/renderer-core.js,
// а обвязка — renderer-player.js, загруженный в vm-песочницу с фейковыми
// audio, document и navigator.mediaSession. Громкость на ↑/↓ намеренно не
// проверяется и не существует: её регулируют колесом мыши.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const core = require(path.join(root, 'src/renderer-core.js'));
const playerSource = fs.readFileSync(path.join(root, 'src/renderer-player.js'), 'utf8');

const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeElement() {
  return {
    textContent: '',
    value: 0,
    hidden: false,
    title: '',
    classList: { toggle() {} },
    setAttribute() {},
    addEventListener() {}
  };
}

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
  let current = -1;
  const keydownHandlers = [];
  const documentRef = {
    addEventListener(type, handler) {
      if (type === 'keydown') keydownHandlers.push(handler);
    }
  };
  const audioListeners = new Map();
  const audio = {
    _src: '',
    paused: true,
    duration: 0,
    currentTime: 0,
    set src(value) {
      this._src = value;
      // Как в браузере: новый источник сбрасывает позицию.
      this.currentTime = 0;
    },
    get src() { return this._src; },
    play() { audio.paused = false; return Promise.resolve(); },
    pause() { audio.paused = true; },
    addEventListener(type, handler) {
      if (!audioListeners.has(type)) audioListeners.set(type, []);
      audioListeners.get(type).push(handler);
    }
  };
  const mediaSession = {
    handlers: new Map(),
    metadata: null,
    playbackState: '',
    positionStates: [],
    setActionHandler(name, handler) { this.handlers.set(name, handler); },
    setPositionState(value) { this.positionStates.push(value); }
  };
  function MediaMetadata(init) { this.init = init; }
  const sandbox = {
    window: { hdabRendererCore: core },
    console: { error: (...args) => state.errors.push(args), warn() {}, info() {} },
    navigator: { mediaSession },
    MediaMetadata
  };
  vm.runInNewContext(playerSource, sandbox);
  const player = sandbox.window.hdabRendererPlayer.createPlayer({
    audio,
    playBtn: {
      addEventListener(type, handler) {
        if (type === 'click') state.playBtnClick = handler;
      }
    },
    controls: {
      trackName: fakeElement(),
      prev: fakeElement(),
      next: fakeElement(),
      shuffle: fakeElement(),
      repeat: fakeElement(),
      repeatBadge: fakeElement(),
      seek: fakeElement(),
      currentTime: fakeElement(),
      duration: fakeElement()
    },
    t: key => key,
    fmt: seconds => String(seconds),
    nextTrackIndex: core.nextTrackIndex,
    prevTrackIndex: core.prevTrackIndex,
    visibleTracks: () => state.tracks,
    renderTracks: () => {},
    setPlayButtonState: playing => state.buttonStates.push(playing),
    setPlayerSubtitle: key => state.subtitles.push(key),
    getCurrent: () => current,
    setCurrent: value => { current = value; },
    documentRef
  });
  player.bindEvents();

  function fireAudio(type) {
    for (const handler of audioListeners.get(type) || []) handler({});
  }
  function press(key, options = {}) {
    const event = {
      key,
      shiftKey: !!options.shiftKey,
      ctrlKey: !!options.ctrlKey,
      metaKey: !!options.metaKey,
      altKey: !!options.altKey,
      target: options.target || null,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }
    };
    for (const handler of keydownHandlers) handler(event);
    return event;
  }
  return {
    player, state, audio, mediaSession, keydownHandlers, fireAudio, press,
    getCurrent: () => current,
    setCurrent: value => { current = value; }
  };
}

// --- Чистые правила: resolvePlaybackShortcut -------------------------------

test('resolvePlaybackShortcut: space toggles playback', () => {
  assert.deepEqual(core.resolvePlaybackShortcut({ key: ' ' }), { action: 'toggle' });
  // Ctrl+Space не краём: сочетание может принадлежать системе или IME.
  assert.equal(core.resolvePlaybackShortcut({ key: ' ', ctrlKey: true }), null);
});

test('resolvePlaybackShortcut: arrows seek by 5 or 30 seconds, ctrl switches tracks', () => {
  assert.deepEqual(core.resolvePlaybackShortcut({ key: 'ArrowRight' }), { action: 'seek', seconds: 5 });
  assert.deepEqual(core.resolvePlaybackShortcut({ key: 'ArrowLeft' }), { action: 'seek', seconds: -5 });
  assert.deepEqual(core.resolvePlaybackShortcut({ key: 'ArrowRight', shiftKey: true }), { action: 'seek', seconds: 30 });
  assert.deepEqual(core.resolvePlaybackShortcut({ key: 'ArrowLeft', shiftKey: true }), { action: 'seek', seconds: -30 });
  assert.deepEqual(core.resolvePlaybackShortcut({ key: 'ArrowRight', ctrlKey: true }), { action: 'next' });
  assert.deepEqual(core.resolvePlaybackShortcut({ key: 'ArrowLeft', ctrlKey: true }), { action: 'prev' });
  // Ctrl+Shift+стрелка — тоже переключение трека, без двойной роли.
  assert.deepEqual(
    core.resolvePlaybackShortcut({ key: 'ArrowRight', ctrlKey: true, shiftKey: true }),
    { action: 'next' }
  );
});

test('resolvePlaybackShortcut: meta/alt and unrelated keys are left to the system', () => {
  assert.equal(core.resolvePlaybackShortcut({ key: 'ArrowRight', metaKey: true }), null);
  assert.equal(core.resolvePlaybackShortcut({ key: 'ArrowRight', altKey: true }), null);
  assert.equal(core.resolvePlaybackShortcut({ key: 'x' }), null);
  assert.equal(core.resolvePlaybackShortcut({ key: 'ArrowUp' }), null);
  assert.equal(core.resolvePlaybackShortcut({ key: 'ArrowDown' }), null);
  assert.equal(core.resolvePlaybackShortcut(null), null);
  assert.equal(core.resolvePlaybackShortcut({}), null);
});

test('resolvePlaybackShortcut: form fields keep their native keyboard', () => {
  const targets = [
    { tagName: 'INPUT' },
    { tagName: 'SELECT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'DIV', isContentEditable: true }
  ];
  for (const target of targets) {
    assert.equal(core.resolvePlaybackShortcut({ key: ' ', target }), null);
    assert.equal(core.resolvePlaybackShortcut({ key: 'ArrowRight', target }), null);
    assert.equal(core.resolvePlaybackShortcut({ key: 'ArrowLeft', ctrlKey: true, target }), null);
  }
  // Кнопка — не поле формы: пробел над ней должен давать play/pause.
  assert.deepEqual(core.resolvePlaybackShortcut({ key: ' ', target: { tagName: 'BUTTON' } }), { action: 'toggle' });
});

// --- Обвязка: горячие клавиши ------------------------------------------------

test('space toggles playback through the global shortcut', async () => {
  const h = makeHarness();
  assert.equal(h.keydownHandlers.length, 1, 'the keydown listener is registered once');
  h.press(' ');
  await flush();
  assert.equal(h.audio._src, 'file:///a.mp3');
  assert.equal(h.audio.paused, false);
  assert.deepEqual(h.state.buttonStates, [true]);
  h.press(' ');
  await flush();
  assert.equal(h.audio.paused, true);
  assert.deepEqual(h.state.buttonStates, [true, false]);
});

test('handled shortcuts prevent the default action, unhandled ones do not', () => {
  const h = makeHarness();
  assert.equal(h.press(' ').defaultPrevented, true);
  assert.equal(h.press('ArrowRight').defaultPrevented, true);
  assert.equal(h.press('x').defaultPrevented, false);
});

test('arrow keys seek the playing track and clamp at the edges', () => {
  const h = makeHarness();
  h.setCurrent(0);
  h.audio.duration = 100;
  h.audio.currentTime = 10;
  h.press('ArrowRight');
  assert.equal(h.audio.currentTime, 15);
  h.press('ArrowRight', { shiftKey: true });
  assert.equal(h.audio.currentTime, 45);
  h.press('ArrowLeft');
  assert.equal(h.audio.currentTime, 40);
  h.audio.currentTime = 2;
  h.press('ArrowLeft', { shiftKey: true });
  assert.equal(h.audio.currentTime, 0, 'seek never goes below zero');
  h.audio.currentTime = 98;
  h.press('ArrowRight');
  assert.equal(h.audio.currentTime, 100, 'seek never goes past the duration');
});

test('ctrl+arrows switch tracks without touching the position', async () => {
  const h = makeHarness();
  h.setCurrent(0);
  h.press('ArrowRight', { ctrlKey: true });
  await flush();
  assert.equal(h.audio._src, 'file:///b.mp3');
  assert.equal(h.getCurrent(), 1);
  h.press('ArrowLeft', { ctrlKey: true });
  await flush();
  assert.equal(h.audio._src, 'file:///a.mp3');
  assert.equal(h.getCurrent(), 0);
});

test('shortcuts stay silent while a dialog is open or a field is focused', () => {
  const h = makeHarness();
  h.press(' ', { target: { closest: () => ({}) } });
  h.press(' ', { target: { tagName: 'INPUT' } });
  assert.equal(h.audio.paused, true, 'nothing may start playing from a dialog or a text field');
  assert.equal(h.audio._src, '');
});

test('the play button and the space shortcut share one toggle', async () => {
  const h = makeHarness();
  await h.state.playBtnClick();
  await flush();
  assert.equal(h.audio.paused, false);
  await h.state.playBtnClick();
  assert.equal(h.audio.paused, true);
});

// --- Обвязка: Media Session ------------------------------------------------------

test('media session actions are registered and drive playback', async () => {
  const h = makeHarness();
  const expected = ['play', 'pause', 'stop', 'nexttrack', 'previoustrack', 'seekbackward', 'seekforward', 'seekto'];
  assert.deepEqual([...h.mediaSession.handlers.keys()].sort(), [...expected].sort());
  assert.equal(h.mediaSession.metadata, null);

  h.audio.duration = 100;
  await h.player.playIndex(0);
  assert.equal(h.mediaSession.metadata.init.title, 'A', 'metadata follows the playing track');
  assert.equal(h.mediaSession.playbackState, 'playing');

  h.mediaSession.handlers.get('pause')();
  assert.equal(h.audio.paused, true);
  assert.equal(h.mediaSession.playbackState, 'paused');
  await h.mediaSession.handlers.get('play')();
  await flush(); // handler не возвращает promise togglePlayback — ждём микротasks
  assert.equal(h.audio.paused, false);
  assert.equal(h.mediaSession.playbackState, 'playing');

  h.mediaSession.handlers.get('seekto')({ seekTime: 50 });
  assert.equal(h.audio.currentTime, 50);
  h.mediaSession.handlers.get('seekto')({ seekTime: NaN });
  assert.equal(h.audio.currentTime, 50, 'a nonsensical seekTo changes nothing');
  h.mediaSession.handlers.get('seekforward')({ seekOffset: 15 });
  assert.equal(h.audio.currentTime, 65);
  h.mediaSession.handlers.get('seekbackward')({});
  assert.equal(h.audio.currentTime, 55, 'the default backward offset is 10 seconds');
  h.mediaSession.handlers.get('stop')();
  assert.equal(h.audio.paused, true);
  assert.equal(h.audio.currentTime, 0);

  h.mediaSession.handlers.get('nexttrack')();
  await flush();
  assert.equal(h.audio._src, 'file:///b.mp3');
  assert.equal(h.mediaSession.metadata.init.title, 'B');
});

test('timeupdate reports the position state to the media session', () => {
  const h = makeHarness();
  h.setCurrent(0);
  h.audio.duration = 100;
  h.audio.currentTime = 30;
  h.fireAudio('timeupdate');
  assert.equal(h.mediaSession.positionStates.length, 1);
  // Объект создан в vm-песочнице: сравниваем поля, а не структуру.
  const position = h.mediaSession.positionStates[0];
  assert.equal(position.duration, 100);
  assert.equal(position.position, 30);
  assert.equal(position.playbackRate, 1);
});