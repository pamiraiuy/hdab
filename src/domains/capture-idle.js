/**
 * Состояние простоя захвата и ретраи локального плеера.
 *
 * Пока ничего не звучит, Chromium не держит ни захват вкладок, ни
 * AudioWorklet, ни кодирование тишины в Discord: машина простоя снимает
 * источники и глушит capture-окно, а watchdog сверяет состояние вкладок по
 * факту. Здесь же — backoff-ретраи подключения локального плеера и функции,
 * которые renderer вызывает при play/pause/ended.
 */
const {
  shutdownStarted,
  publishCaptureStatus,
  suspendPlayer,
  resumePlayer,
  isWindowAlive,
  mainContents,
  contentsIsAudible,
  browserAudioBindings,
  idleAudioState,
  localRetryState,
  getCaptureManager
} = require('./capture-state.js');

// Отключение захвата при простое: пока ничего не звучит, Chromium не держит
// ни захват вкладок, ни AudioWorklet, ни кодирование тишины в Discord.
const AUDIO_IDLE_TIMEOUT_MS = 20_000;
// Пока захват отключён, состояние вкладок сверяется по факту: событие можно
// пропустить (привязка создана на уже играющей вкладке), и звук остался бы
// в тишине до следующего события медиа.
const AUDIO_IDLE_WATCHDOG_MS = 5_000;

// Активность — это воспроизведение, а не звучание: в тихих участках видео
// Chromium перестаёт считать вкладку audible, хотя воспроизведение идёт.
function syncPlayingTabs() {
  for (const binding of browserAudioBindings.values()) {
    if (binding.released) {
      idleAudioState.playingTabs.delete(binding.id);
      continue;
    }
    if (binding.playing || contentsIsAudible(binding.contents)) idleAudioState.playingTabs.add(binding.id);
    else idleAudioState.playingTabs.delete(binding.id);
  }
}

function audioIsActive() {
  // Локальный плеер считается активным и по IPC от renderer, и по факту
  // звучания окна: IPC может опоздать или потеряться (перезагрузка renderer).
  const localWindowAudible = Boolean(isWindowAlive() && contentsIsAudible(mainContents()));
  syncPlayingTabs();
  return idleAudioState.localPlaying || localWindowAudible || idleAudioState.playingTabs.size > 0;
}

function cancelAudioIdleTimer() {
  if (idleAudioState.timer) {
    clearTimeout(idleAudioState.timer);
    idleAudioState.timer = null;
  }
}

function scheduleAudioIdleCheck() {
  cancelAudioIdleTimer();
  if (shutdownStarted()) return;
  if (audioIsActive()) return;
  idleAudioState.timer = setTimeout(() => {
    idleAudioState.timer = null;
    if (!audioIsActive() && !shutdownStarted()) suspendAudioCapture();
  }, AUDIO_IDLE_TIMEOUT_MS);
  idleAudioState.timer.unref?.();
}

function stopIdleWatchdog() {
  if (idleAudioState.watchdog) {
    clearInterval(idleAudioState.watchdog);
    idleAudioState.watchdog = null;
  }
}

function startIdleWatchdog() {
  stopIdleWatchdog();
  idleAudioState.watchdog = setInterval(() => {
    if (shutdownStarted() || !idleAudioState.suspended) return;
    if (audioIsActive()) noteAudioActivity();
  }, AUDIO_IDLE_WATCHDOG_MS);
  idleAudioState.watchdog.unref?.();
}

function suspendAudioCapture() {
  if (idleAudioState.suspended || shutdownStarted()) return;
  idleAudioState.suspended = true;
  getCaptureManager()?.releaseLiveSources();
  getCaptureManager()?.suspendCapture();
  suspendPlayer();
  startIdleWatchdog();
  console.info('Hjvfy Discord Audio Bot: audio capture suspended (nothing is playing).');
}

function resumeAudioCapture() {
  if (!idleAudioState.suspended) return;
  idleAudioState.suspended = false;
  stopIdleWatchdog();
  getCaptureManager()?.resumeCapture();
  // Источники были освобождены при остановке — возвращаем их, иначе играющая
  // вкладка осталась бы без звука до следующего события медиа.
  getCaptureManager()?.restoreDesiredSources();
  resumePlayer();
  console.info('Hjvfy Discord Audio Bot: audio capture resumed.');
}

function ensureLocalAudioCapture() {
  if (!idleAudioState.localPlaying || !isWindowAlive()) return;
  const id = Number(mainContents().id);
  const manager = getCaptureManager();
  if (manager?.sources.has(id) || manager?.pendingSources.has(id)) return;
  attachLocalAudioCapture(mainContents());
}

function noteAudioActivity() {
  if (shutdownStarted()) return;
  cancelAudioIdleTimer();
  if (idleAudioState.suspended) {
    resumeAudioCapture();
    ensureLocalAudioCapture();
  }
}

async function attachLocalAudioCapture(contents) {
  const manager = getCaptureManager();
  if (shutdownStarted() || !contents || contents.isDestroyed() || !manager || manager.destroyed) return;
  try {
    await manager.addSource(contents, 1);
    localRetryState.attempts = 0;
    if (localRetryState.timer) clearTimeout(localRetryState.timer);
    localRetryState.timer = null;
    console.info('Hjvfy Discord Audio Bot local player audio capture is ready.');
  } catch (error) {
    if (shutdownStarted() || contents.isDestroyed() || mainContents() !== contents) return;
    const exponent = Math.min(localRetryState.attempts, 4);
    const delay = Math.min(5_000, 350 * (2 ** exponent));
    localRetryState.attempts += 1;
    console.warn(`Local player audio capture failed; retrying in ${delay} ms:`, error.message || error);
    queueLocalAudioCaptureRetry(contents, delay);
  }
}

function queueLocalAudioCaptureRetry(contents, requestedDelay = null) {
  if (
    shutdownStarted() || !contents || contents.isDestroyed() ||
    !isWindowAlive() || mainContents() !== contents || localRetryState.timer
  ) return;
  const exponent = Math.min(localRetryState.attempts, 4);
  const delay = requestedDelay === null ? Math.min(5_000, 350 * (2 ** exponent)) : requestedDelay;
  localRetryState.timer = setTimeout(() => {
    localRetryState.timer = null;
    // Пауза между ошибкой и ретраем не повод поднимать захват: иначе окно
    // кодировало бы тишину до срабатывания idle-таймера, а после краха
    // capture-окна источник мог бы «оживать» уже без воспроизведения.
    if (mainContents() === contents && idleAudioState.localPlaying) attachLocalAudioCapture(contents);
  }, delay);
}

// Сигнал renderer'а о локальном воспроизведении: play/pause/ended/error
// элемента <audio>. Это самый ранний сигнал о локальном плеере, его и держим
// в флаге. Флаг участвует в audioIsActive() и разрешает «дозвон»
// ensureLocalAudioCapture().
function handleLocalAudioPlaying(playing) {
  idleAudioState.localPlaying = Boolean(playing);
  if (playing) {
    publishCaptureStatus('playing');
    noteAudioActivity();
    ensureLocalAudioCapture();
  } else {
    publishCaptureStatus('paused');
    // Пауза отменяет отложенный ретрай захвата и сбрасывает его backoff:
    // следующее воспроизведение начнёт подключение с нуля, а не с задержкой
    // прошлой сессии. ensureLocalAudioCapture() поднимет источник сразу.
    if (localRetryState.timer) clearTimeout(localRetryState.timer);
    localRetryState.timer = null;
    localRetryState.attempts = 0;
    scheduleAudioIdleCheck();
  }
}

function resumeCaptureForPlayback() {
  if (shutdownStarted() || !idleAudioState.localPlaying) return false;
  noteAudioActivity();
  ensureLocalAudioCapture();
  return !idleAudioState.suspended;
}

function restartCaptureForPlayback() {
  if (shutdownStarted() || !isWindowAlive()) return false;
  const contents = mainContents();
  const manager = getCaptureManager();
  if (!manager || manager.destroyed) return false;

  if (idleAudioState.localPlaying || contentsIsAudible(contents)) {
    noteAudioActivity();
  } else if (idleAudioState.suspended) {
    resumeAudioCapture();
    scheduleAudioIdleCheck();
  }

  const id = Number(contents.id);
  if (idleAudioState.localPlaying || contentsIsAudible(contents)) {
    manager.stopSource(id, { keepDesired: true });
    attachLocalAudioCapture(contents);
  }
  return !idleAudioState.suspended;
}

function stopLocalPlayback(contents) {
  if (!contents || contents.isDestroyed()) return;
  // Новая страница или пересоздание renderer: сигнал «играю» от старого
  // документа больше не актуален, иначе флаг localPlaying навсегда
  // заблокировал бы переход захвата в простой.
  if (mainContents() === contents) {
    idleAudioState.localPlaying = false;
    publishCaptureStatus('idle');
  }
  getCaptureManager()?.stopSource(contents.id);
}

const getIdleState = () => idleAudioState;

module.exports = {
  audioIsActive,
  scheduleAudioIdleCheck,
  cancelAudioIdleTimer,
  startIdleWatchdog,
  stopIdleWatchdog,
  noteAudioActivity,
  attachLocalAudioCapture,
  ensureLocalAudioCapture,
  queueLocalAudioCaptureRetry,
  handleLocalAudioPlaying,
  resumeCaptureForPlayback,
  restartCaptureForPlayback,
  stopLocalPlayback,
  getIdleState
};