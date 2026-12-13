/**
 * Домен захвата звука — фасад.
 *
 * Окно hdab-capture://internal/capture.html микширует источники (вкладки
 * браузера и локальный плеер) и отдаёт PCM-кадры. Реализация разложена на
 * подмодули: capture-state.js — мутабельное состояние и инъекции,
 * capture-manager.js — окно захвата, WebSocket-сервер и машина источников,
 * capture-bindings.js — привязки вкладок браузера, capture-idle.js — машина
 * простоя и ретраи локального плеера. Этот файл сохраняет прежний публичный
 * API домена: main.js и тесты продолжают импортировать только его.
 */
const {
  setMainWindow,
  setPlayerHooks,
  setShutdownGuard,
  setCaptureStatusHook,
  publishCaptureStatus,
  getCaptureManager,
  setCaptureManager,
  idleAudioState,
  localRetryState
} = require('./capture-state.js');
const {
  AudioCaptureManager,
  createCaptureManager,
  ensureCaptureManager,
  isRegisteredAudioSource
} = require('./capture-manager.js');
const {
  startBrowserAudioCapture,
  stopBrowserAudioCapture,
  scheduleBrowserAudioReconnectByContents,
  setBrowserAudioVolume,
  clearAllBrowserAudioBindings,
  registerBrowserAudioBinding,
  getBrowserAudioBindings
} = require('./capture-bindings.js');
const {
  resumeCaptureForPlayback,
  restartCaptureForPlayback,
  handleLocalAudioPlaying,
  startIdleWatchdog,
  stopIdleWatchdog,
  attachLocalAudioCapture,
  ensureLocalAudioCapture,
  scheduleAudioIdleCheck,
  cancelAudioIdleTimer,
  audioIsActive,
  stopLocalPlayback,
  getIdleState
} = require('./capture-idle.js');

// Сбрасывает всё состояние локального захвата: таймеры простоя и ретраев,
// флаги воспроизведения, привязки вкладок и сам менеджер захвата.
function resetLocalAudioState() {
  cancelAudioIdleTimer();
  stopIdleWatchdog();
  publishCaptureStatus('idle');
  idleAudioState.localPlaying = false;
  if (localRetryState.timer) clearTimeout(localRetryState.timer);
  localRetryState.timer = null;
  localRetryState.attempts = 0;
  clearAllBrowserAudioBindings();
  getCaptureManager()?.destroy();
}

// Алиас setMainWindow для вызывающего кода, привыкшего к «window».
function setWindow(window) {
  setMainWindow(window);
}

module.exports = {
  setMainWindow,
  setPlayerHooks,
  setCaptureStatusHook,
  setShutdownGuard,
  createCaptureManager,
  ensureCaptureManager,
  getCaptureManager,
  startBrowserAudioCapture,
  stopBrowserAudioCapture,
  scheduleBrowserAudioReconnectByContents,
  setBrowserAudioVolume,
  clearAllBrowserAudioBindings,
  resumeCaptureForPlayback,
  restartCaptureForPlayback,
  handleLocalAudioPlaying,
  startIdleWatchdog,
  stopIdleWatchdog,
  resetLocalAudioState,
  isRegisteredAudioSource,
  attachLocalAudioCapture,
  ensureLocalAudioCapture,
  registerBrowserAudioBinding,
  scheduleAudioIdleCheck,
  cancelAudioIdleTimer,
  audioIsActive,
  getBrowserAudioBindings,
  getIdleState,
  AudioCaptureManager,
  setCaptureManager,
  setWindow,
  stopLocalPlayback
};