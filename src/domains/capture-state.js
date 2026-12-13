/**
 * Общее состояние и инъекции домена захвата звука.
 *
 * Единственный источник правды для мутабельных слотов: главное окно и его
 * guard-и (завершение, хуки плеера, хук статусов), менеджер захвата,
 * привязки вкладок браузера, состояние простоя и backoff ретраев локального
 * плеера. Подсистемы (capture-idle, capture-bindings, capture-manager)
 * читают и пишут состояние только здесь, поэтому циклических импортов
 * между ними нет.
 */

// Инъекции из main-процесса.
let mainWindow = null;
let playerHooks = {
  suspend: () => {},
  resume: () => {}
};
let shutdownGuardProvider = () => false;
let captureStatusHook = () => {};
let captureManagerSlot = null;
let browserAudioCaptureGainSlot = 1;

// Привязки вкладок браузера пишет capture-bindings, состояние простоя —
// capture-idle; обе подсистемы читают данные друг друга, поэтому объекты
// живут в общем слоте.
const browserAudioBindings = new Map();
const idleAudioState = {
  localPlaying: false,
  playingTabs: new Set(),
  timer: null,
  watchdog: null,
  suspended: false
};
// Backoff ретраев захвата локального плеера: таймер гасится на паузе,
// сбросе состояния и успешном подключении.
const localRetryState = {
  timer: null,
  attempts: 0
};

function setMainWindow(window) {
  mainWindow = window || null;
}
function setPlayerHooks(hooks) {
  playerHooks = {
    suspend: hooks?.suspend || playerHooks.suspend,
    resume: hooks?.resume || playerHooks.resume
  };
}
function setShutdownGuard(provider) {
  shutdownGuardProvider = typeof provider === 'function' ? provider : () => false;
}
function setCaptureStatusHook(hook) {
  captureStatusHook = typeof hook === 'function' ? hook : () => {};
}
function shutdownStarted() {
  return shutdownGuardProvider();
}
function publishCaptureStatus(status, error = '') {
  captureStatusHook({ status, error });
}
// Пауза/возобновление локального плеера (элемент <audio> в renderer) —
// хуки приходят инъекцией setPlayerHooks из main.
function suspendPlayer() {
  playerHooks.suspend();
}
function resumePlayer() {
  playerHooks.resume();
}
const isWindowAlive = () => Boolean(mainWindow && !mainWindow.isDestroyed());
const mainContents = () => (isWindowAlive() ? mainWindow.webContents : null);

function getCaptureManager() {
  return captureManagerSlot;
}
function setCaptureManager(manager) {
  captureManagerSlot = manager;
}
function getBrowserAudioCaptureGain() {
  return browserAudioCaptureGainSlot;
}
function setBrowserAudioCaptureGain(value) {
  browserAudioCaptureGainSlot = value;
}

// Лимита на число источников нет: звук всех вкладок микшируется в одном
// capture-окне, а не в отдельных стоках, поэтому десятки вкладок не
// растягивают окно и не расходуют ресурсы кратно.
function clampGain(value, fallback = 1) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

function contentsIsAudible(contents) {
  if (!contents || contents.isDestroyed()) return false;
  try {
    return contents.isCurrentlyAudible();
  } catch {
    return false;
  }
}

module.exports = {
  setMainWindow,
  setPlayerHooks,
  setShutdownGuard,
  setCaptureStatusHook,
  shutdownStarted,
  publishCaptureStatus,
  suspendPlayer,
  resumePlayer,
  isWindowAlive,
  mainContents,
  clampGain,
  contentsIsAudible,
  browserAudioBindings,
  idleAudioState,
  localRetryState,
  getCaptureManager,
  setCaptureManager,
  getBrowserAudioCaptureGain,
  setBrowserAudioCaptureGain
};