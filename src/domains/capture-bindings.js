/**
 * Привязки вкладок браузера к захвату звука.
 *
 * Каждая вкладка получает binding: слушатели media/audio-state событий её
 * WebContents, backoff-таймер реконнекта и флаг воспроизведения. Здесь же —
 * публичный API браузерного захвата (start/stop/volume), который main.js
 * вызывает из IPC-обработчиков audio-capture:*.
 */
const { webContents } = require('electron');
const {
  shutdownStarted,
  clampGain,
  contentsIsAudible,
  isWindowAlive,
  mainContents,
  browserAudioBindings,
  idleAudioState,
  getCaptureManager,
  getBrowserAudioCaptureGain,
  setBrowserAudioCaptureGain
} = require('./capture-state.js');
const {
  noteAudioActivity,
  scheduleAudioIdleCheck
} = require('./capture-idle.js');

const BROWSER_AUDIO_RECONNECT_BASE_MS = 350;
const BROWSER_AUDIO_RECONNECT_MAX_MS = 5_000;
const BROWSER_AUDIO_STABLE_MS = 30_000;

function detachBrowserAudioEvents(binding) {
  if (binding.reconnectTimer) {
    clearTimeout(binding.reconnectTimer);
    binding.reconnectTimer = null;
  }
  if (binding.stableTimer) {
    clearTimeout(binding.stableTimer);
    binding.stableTimer = null;
  }
  if (binding.handlers) {
    try {
      binding.contents.removeListener('audio-state-changed', binding.handlers.onAudioStateChanged);
      binding.contents.removeListener('media-started-playing', binding.handlers.onMediaStartedPlaying);
      binding.contents.removeListener('media-paused', binding.handlers.onMediaPaused);
      binding.contents.removeListener('did-finish-load', binding.handlers.onDidLoad);
      binding.contents.removeListener('destroyed', binding.handlers.onDestroyed);
    } catch {}
  }
  binding.handlers = null;
}

// Снимает привязку вкладки к захвату звука: вкладка закрыта, её WebContents
// уничтожен или приложение завершается. Сам источник в миксере останавливается
// отдельно — вызывающий код вызывает stopSource менеджера захвата.
function releaseBrowserAudioBinding(binding) {
  if (!binding) return;
  binding.released = true;
  binding.reconnectInFlight = null;
  detachBrowserAudioEvents(binding);
  if (browserAudioBindings.get(binding.id) === binding) browserAudioBindings.delete(binding.id);
  idleAudioState.playingTabs.delete(binding.id);
  scheduleAudioIdleCheck();
}

function clearAllBrowserAudioBindings(stopSources = false) {
  for (const binding of [...browserAudioBindings.values()]) {
    const sourceId = binding.id;
    releaseBrowserAudioBinding(binding);
    if (stopSources) getCaptureManager()?.stopSource(sourceId);
  }
}

function getBrowserReconnectDelay(binding) {
  const exponent = Math.min(binding.reconnectAttempts, 4);
  return Math.min(BROWSER_AUDIO_RECONNECT_MAX_MS, BROWSER_AUDIO_RECONNECT_BASE_MS * (2 ** exponent));
}

function scheduleBrowserAudioReconnect(binding, reason, requestedDelay = null) {
  const manager = getCaptureManager();
  if (!binding || binding.released || binding.contents.isDestroyed()) return;
  if (!manager || manager.destroyed) return;

  const sourceId = binding.id;
  if (manager.sources.has(sourceId) || manager.pendingSources.has(sourceId)) return;
  if (binding.reconnectInFlight) return;
  // Playback-started events can shorten a previously scheduled backoff so a
  // new video is not forced to wait for an old idle retry timer.
  if (binding.reconnectTimer) {
    if (requestedDelay === null) return;
    clearTimeout(binding.reconnectTimer);
    binding.reconnectTimer = null;
  }

  const delay = requestedDelay === null ? getBrowserReconnectDelay(binding) : Math.max(0, requestedDelay);

  binding.reconnectTimer = setTimeout(() => {
    binding.reconnectTimer = null;
    if (binding.released || binding.contents.isDestroyed()) return;
    const currentManager = getCaptureManager();
    if (!currentManager || currentManager.destroyed) return;
    if (currentManager.sources.has(sourceId) || currentManager.pendingSources.has(sourceId)) return;

    const contents = binding.contents;
    let reconnectError = null;
    const reconnectPromise = currentManager.addSource(contents, getBrowserAudioCaptureGain())
      .then(() => {
        if (binding.released) {
          // Не останавливаем источник, если вкладка уже заново зарегистрирована.
          if (!browserAudioBindings.has(sourceId)) currentManager.stopSource(sourceId);
          return;
        }
        console.info(`Browser audio capture restored for WebContents ${sourceId} (${reason}).`);
      })
      .catch(error => {
        reconnectError = error;
      })
      .finally(() => {
        if (binding.released) return;
        binding.reconnectInFlight = null;
        if (reconnectError) {
          binding.reconnectAttempts += 1;
          console.warn(
            `Browser audio capture retry ${binding.reconnectAttempts} failed for WebContents ${sourceId}:`,
            reconnectError.message || reconnectError
          );
          scheduleBrowserAudioReconnect(binding, 'retry after capture error');
        }
      });

    binding.reconnectInFlight = reconnectPromise;
  }, delay);
}

// Регистрирует вкладку как источник звука (или возвращает уже существующую привязку).
function registerBrowserAudioBinding(contents) {
  const id = Number(contents.id);
  const existing = browserAudioBindings.get(id);
  if (existing && !existing.released && existing.contents === contents) return existing;
  if (existing) releaseBrowserAudioBinding(existing);

  const binding = {
    id,
    contents,
    released: false,
    playing: false,
    reconnectTimer: null,
    reconnectInFlight: null,
    reconnectAttempts: 0,
    stableTimer: null,
    handlers: null
  };
  binding.handlers = {
    onAudioStateChanged: event => {
      // Electron отдаёт audible внутри объекта события; старый второй аргумент
      // всегда был undefined, поэтому играющая вкладка считалась тишиной.
      const audible = typeof event?.audible === 'boolean' ? event.audible : contentsIsAudible(binding.contents);
      if (audible) {
        noteAudioActivity();
        binding.reconnectAttempts = 0;
        scheduleBrowserAudioReconnect(binding, 'audio-state-changed', 100);
      } else if (!binding.playing) {
        // Тишина в тихом участке видео — не повод считать вкладку остановленной:
        // решение принимает только состояние воспроизведения.
        scheduleAudioIdleCheck();
      }
    },
    onMediaStartedPlaying: () => {
      binding.playing = true;
      idleAudioState.playingTabs.add(binding.id);
      noteAudioActivity();
      binding.reconnectAttempts = 0;
      scheduleBrowserAudioReconnect(binding, 'media-started-playing', 100);
    },
    onMediaPaused: () => {
      binding.playing = false;
      if (!contentsIsAudible(binding.contents)) idleAudioState.playingTabs.delete(binding.id);
      scheduleAudioIdleCheck();
    },
    onDidLoad: () => {
      // Полная перезагрузка страницы останавливает медиа без media-paused.
      binding.playing = false;
      scheduleAudioIdleCheck();
    },
    onDestroyed: () => {
      if (binding.released) return;
      releaseBrowserAudioBinding(binding);
      getCaptureManager()?.stopSource(binding.id);
    }
  };
  contents.on('audio-state-changed', binding.handlers.onAudioStateChanged);
  contents.on('media-started-playing', binding.handlers.onMediaStartedPlaying);
  contents.on('media-paused', binding.handlers.onMediaPaused);
  contents.on('did-finish-load', binding.handlers.onDidLoad);
  contents.once('destroyed', binding.handlers.onDestroyed);
  browserAudioBindings.set(id, binding);
  // Вкладка могла уже играть до создания привязки — тогда событие audible
  // больше не придёт, поэтому начальное состояние берём у самого webContents.
  if (contentsIsAudible(contents)) {
    idleAudioState.playingTabs.add(id);
    noteAudioActivity();
  }
  return binding;
}

function startBrowserAudioCapture(webContentsId, gain) {
  const id = Number(webContentsId);
  const contents = webContents.fromId(id);
  if (!contents) throw new Error('Встроенная вкладка браузера не найдена или недоступна.');
  // Проверки идут до регистрации привязки: иначе неудачный старт оставил бы
  // обработчики вкладки и запись в browserAudioBindings без источника.
  if (shutdownStarted()) throw new Error('Приложение закрывается.');
  const manager = getCaptureManager();
  if (!manager || manager.destroyed) {
    throw new Error('Захват звука ещё не готов.');
  }
  // Звук всех вкладок смешивается: к уже подключённым добавляется ещё одна.
  registerBrowserAudioBinding(contents);
  setBrowserAudioCaptureGain(clampGain(gain));
  return manager.addSource(contents, getBrowserAudioCaptureGain());
}

function stopBrowserAudioCapture(webContentsId) {
  const binding = browserAudioBindings.get(Number(webContentsId));
  if (binding) releaseBrowserAudioBinding(binding);
  getCaptureManager()?.stopSource(Number(webContentsId));
  return { ok: true };
}

// Повтор захвата по id WebContents: привязка уже содержит счётчик попыток.
function scheduleBrowserAudioReconnectByContents(webContentsId, reason) {
  const binding = browserAudioBindings.get(Number(webContentsId));
  if (!binding) return false;
  binding.reconnectAttempts += 1;
  scheduleBrowserAudioReconnect(binding, reason);
  return true;
}

// Громкость браузерных источников (вкладки). Локальный плеер намеренно
// исключаем: его громкость задаёт элемент <audio>, и повторное ослабление
// в микшере означало бы двойное затухание в Discord при тихом ползунке
// (Gain элемента × gain источника). Локальный путь остаётся «как слышу —
// так и уходит в эфир»: capture gain всегда 1.
function setBrowserAudioVolume(value) {
  const gain = clampGain(value);
  setBrowserAudioCaptureGain(gain);
  const localId = isWindowAlive() ? Number(mainContents().id) : null;
  const manager = getCaptureManager();
  for (const id of manager?.sources || []) {
    if (id === localId) continue;
    manager.setGain(id, gain);
  }
  return { ok: true };
}

const getBrowserAudioBindings = () => browserAudioBindings;

module.exports = {
  registerBrowserAudioBinding,
  clearAllBrowserAudioBindings,
  scheduleBrowserAudioReconnect,
  BROWSER_AUDIO_STABLE_MS,
  startBrowserAudioCapture,
  stopBrowserAudioCapture,
  scheduleBrowserAudioReconnectByContents,
  setBrowserAudioVolume,
  getBrowserAudioBindings
};