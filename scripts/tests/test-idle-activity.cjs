// Regression test for the idle capture switch in src/main.js.
// Runs the real module with stubbed Electron and a controllable clock:
// a quiet stretch inside a playing video (audio-state-changed audible:false)
// must not be treated as "nothing is playing".
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..', '..');
const mainPath = process.env.HDAB_MAIN_PATH || path.join(root, 'src', 'main.js');

const noop = () => {};
const chain = new Proxy(function () { return chain; }, {
  get: (t, k) => {
    if (k === 'then' || k === 'catch' || k === 'finally') return undefined;
    if (k === Symbol.toPrimitive || k === Symbol.iterator) return undefined;
    return chain;
  },
  apply: () => chain,
  construct: () => chain
});
const never = new Promise(() => {});
const appStub = new Proxy({}, {
  get: (t, k) => {
    if (k === 'whenReady') return () => never;
    if (k === 'on' || k === 'once') return () => appStub;
    if (k === 'commandLine') return { appendSwitch: noop };
    if (k === 'getPath') return () => '/tmp/hdab-idle-test';
    return chain;
  }
});
const origLoad = Module._load;
Module._load = function (request, _parent, _isMain) {
  if (request === 'electron') {
    return new Proxy({ app: appStub }, {
      get: (t, k) => (k === 'app' ? appStub : chain)
    });
  }
  return origLoad.apply(this, arguments);
};

// Controllable clock: only the idle timeout and the suspended watchdog are faked.
const fakeTimers = new Map();
let fakeTimerSeq = 0;
const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
const realSetInterval = global.setInterval;
const FAKE_DELAYS = new Set([20_000, 5_000]);

function registerFakeTimer(fn, delay, repeat) {
  const id = { fn, delay, repeat, cleared: false, unref() { return this; } };
  fakeTimerSeq += 1;
  fakeTimers.set(fakeTimerSeq, id);
  return id;
}
global.setTimeout = function (fn, delay, ...args) {
  if (FAKE_DELAYS.has(delay)) return registerFakeTimer(fn, delay, false);
  return realSetTimeout(fn, delay, ...args);
};
global.setInterval = function (fn, delay, ...args) {
  if (FAKE_DELAYS.has(delay)) return registerFakeTimer(fn, delay, true);
  return realSetInterval(fn, delay, ...args);
};
global.clearTimeout = function (id) {
  if (id && typeof id === 'object' && 'fn' in id) { id.cleared = true; return; }
  return realClearTimeout(id);
};
global.clearInterval = global.clearTimeout;

function runFakeTimers() {
  for (const id of [...fakeTimers.values()]) {
    if (id.cleared || id.repeat) continue;
    id.cleared = true;
    id.fn();
  }
}

// Домен захвата звука — самостоятельный модуль: idle-watchdog и привязки
// живут в нём, main.js их больше не содержит.
const { EventEmitter } = require('events');
const I = require(mainPath.replace('main.js', 'domains/audio-capture.js'));

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
}

class FakeContents extends EventEmitter {
  constructor(id, { audible = false } = {}) {
    super();
    this.id = id;
    this.audible = audible;
    this.destroyed = false;
  }
  isDestroyed() { return this.destroyed; }
  isCurrentlyAudible() { return this.audible; }
}

const captureCalls = { releaseLive: 0, suspend: 0, resume: 0, restore: 0, addSource: 0, stopSource: 0 };
const fakeManager = {
  sources: new Set(),
  pendingSources: new Map(),
  destroyed: false,
  releaseLiveSources() { captureCalls.releaseLive += 1; },
  suspendCapture() { captureCalls.suspend += 1; },
  resumeCapture() { captureCalls.resume += 1; },
  restoreDesiredSources() { captureCalls.restore += 1; },
  stopSource(id, options) {
    captureCalls.stopSource += 1;
    this.sources.delete(Number(id));
    if (!options?.keepDesired) this.desiredSources.delete(Number(id));
  },
  addSource(contents) { captureCalls.addSource += 1; this.sources.add(Number(contents.id)); return Promise.resolve(); }
};
I.setCaptureManager(fakeManager);

const mainContents = new FakeContents(1);
I.setWindow({ isDestroyed: () => false, webContents: mainContents });

const tab = new FakeContents(42);
const binding = I.registerBrowserAudioBinding(tab);
check('binding starts not playing', binding.playing === false && !I.audioIsActive());

// Playback starts, then the video reaches a quiet stretch where Chromium
// reports audible: false although playback continues.
tab.emit('media-started-playing');
tab.audible = false;
tab.emit('audio-state-changed', { audible: false });
check('quiet stretch keeps the tab active', I.audioIsActive() === true,
  `playingTabs=${I.getIdleState().playingTabs.size}`);

// The idle countdown may be armed by that event, but it must not suspend.
I.scheduleAudioIdleCheck();
runFakeTimers();
check('no suspend during a quiet stretch', captureCalls.suspend === 0,
  `suspend calls=${captureCalls.suspend}`);

// The old bug read the audible flag from a second argument Electron never sends.
tab.emit('audio-state-changed', { audible: true });
check('audible event object is read', I.getIdleState().playingTabs.has(42));

// Real pause: after the idle window capture is released and suspended.
tab.emit('media-paused');
check('pause clears the playing flag', binding.playing === false);
I.scheduleAudioIdleCheck();
runFakeTimers();
check('suspend after a real pause', captureCalls.suspend === 1 && captureCalls.releaseLive === 1,
  `suspend=${captureCalls.suspend} release=${captureCalls.releaseLive}`);

// Playback resumes: capture comes back, sources are restored.
tab.emit('media-started-playing');
check('resume restores capture', I.getIdleState().suspended === false && captureCalls.resume === 1 && captureCalls.restore === 1,
  `resume=${captureCalls.resume} restore=${captureCalls.restore}`);

// releaseLiveSources() must not forget which sources should be captured.
const manager = Object.create(I.AudioCaptureManager.prototype);
manager.desiredSources = new Map([[7, { contents: new FakeContents(7), gain: 1 }]]);
manager.sources = new Set([7]);
manager.sourceRequestIds = new Map();
manager.pendingSources = new Map();
manager.destroyed = true;
manager.captureWindow = null;
manager.windowReady = false;
manager.stopSource(7, { keepDesired: true });
check('released source stays desired', !manager.sources.has(7) && manager.desiredSources.has(7));

// Локальный плеер: IPC local-audio:playing — самый ранний сигнал, и флаг
// localPlaying участвует в активности. Раньше флаг не выставлялся вовсе, и
// ensureLocalAudioCapture («дозвон» потерянного источника) не работал.
const suspendBefore = captureCalls.suspend;
tab.emit('media-paused');
tab.audible = false;

I.handleLocalAudioPlaying(true);
check('local playing keeps capture active',
  I.getIdleState().localPlaying === true && I.audioIsActive() === true);
I.scheduleAudioIdleCheck();
runFakeTimers();
check('local playing disarms the idle timer',
  captureCalls.suspend === suspendBefore,
  `suspend calls=${captureCalls.suspend}`);

I.handleLocalAudioPlaying(false);
check('local pause clears the flag', I.getIdleState().localPlaying === false);
I.scheduleAudioIdleCheck();
runFakeTimers();
check('idle suspends after local pause',
  captureCalls.suspend === suspendBefore + 1,
  `suspend calls=${captureCalls.suspend}`);

// Connect Bot refreshes the local subscription without inventing playback state.
I.setCaptureManager(fakeManager);
I.getIdleState().localPlaying = false;
mainContents.audible = true;
I.getIdleState().suspended = true;
const stopSourceBeforeReconnect = captureCalls.stopSource;
const addSourceBeforeReconnect = captureCalls.addSource;
I.restartCaptureForPlayback();
check('Discord reconnect refreshes capture after the playing flag was reset',
  captureCalls.stopSource === stopSourceBeforeReconnect + 1 &&
  captureCalls.addSource === addSourceBeforeReconnect + 1 &&
  I.getIdleState().localPlaying === false &&
  I.getIdleState().suspended === false,
  `addSource=${captureCalls.addSource}`);
mainContents.audible = false;

// Connecting while paused must not mark playback active or cancel idle shutdown.
const stopSourceBeforePausedConnect = captureCalls.stopSource;
I.restartCaptureForPlayback();
check('Discord connect while paused does not restart an inactive local source',
  captureCalls.stopSource === stopSourceBeforePausedConnect &&
  I.getIdleState().localPlaying === false,
  `stopSource=${captureCalls.stopSource}`);
I.scheduleAudioIdleCheck();
runFakeTimers();
check('capture returns to idle after reconnect while paused',
  I.getIdleState().suspended === true && captureCalls.suspend === suspendBefore + 2,
  `suspend=${captureCalls.suspend}`);

const failures = results.filter(r => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.detail ? ` (${r.detail})` : ''}`);
}
if (failures.length) {
  console.error(`\n${failures.length} of ${results.length} checks failed.`);
  process.exit(1);
}
console.log(`\n${results.length} idle-activity checks passed.`);
