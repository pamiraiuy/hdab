/**
 * Менеджер захвата: main-процессная половина микшера.
 *
 * Владеет скрытым окном захвата, WebSocket-сервером PCM-кадров, машиной
 * состояний источников (desired/sources/pending), heartbeat'ом сокета и
 * watchdog'ом свежести кадров. Окно перезапускается с backoff при сбое
 * renderer'а, а желаемые источники восстанавливаются после рестарта.
 */
const { BrowserWindow, ipcMain, webContents } = require('electron');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { WebSocketServer } = require('ws');
// Тесты исполняют исходники через Module._compile, поэтому константы
// резолвим от фактического пути этого файла, а не от текущего каталога.
let CAPTURE_URL = 'hdab-capture://internal/capture.html';
let PCM_FRAME_BYTES = 960 * 2 * 2;
try {
  const captureConstants = require('../constants.js');
  CAPTURE_URL = captureConstants.CAPTURE_URL || CAPTURE_URL;
  PCM_FRAME_BYTES = captureConstants.PCM_FRAME_BYTES || PCM_FRAME_BYTES;
} catch {}

const {
  publishCaptureStatus,
  isWindowAlive,
  mainContents,
  clampGain,
  browserAudioBindings,
  idleAudioState,
  getCaptureManager,
  setCaptureManager
} = require('./capture-state.js');
const {
  scheduleBrowserAudioReconnect,
  BROWSER_AUDIO_STABLE_MS
} = require('./capture-bindings.js');
const {
  queueLocalAudioCaptureRetry
} = require('./capture-idle.js');

// Heartbeat WebSocket захвата: браузер отвечает на ping pong'ом автоматически
// (протокол WebSocket). Потерянный pong означает half-open TCP: событие close
// тогда не придёт никогда, кадры молча перестанут идти, и без heartbeat'а
// тишина в Discord была бы незаметна.
// Перезапуск окна при потере heartbeat — тот же путь, что и при capture:error.
const CAPTURE_HEARTBEAT_INTERVAL_MS = 5_000;
// Watchdog свежести кадров: heartbeat доказывает, что сокет жив, но не то, что
// worklet реально кодирует — Chromium может остановить render quantum скрытого
// окна при работающем сокете. Период кадра 20 мс, поэтому тишина дольше 10 с —
// уже сбой, и окно захвата перезапускается тем же путём, что и потеря heartbeat.
const CAPTURE_FRAME_STALL_MS = 10_000;
// Потолок backoff рестарта capture-окна: ранние попытки быстрые (восстановление
// после разового краша), при персистентном сбое окно не дёргается каждые 5 с.
const CAPTURE_RESTART_MAX_MS = 30_000;

class AudioCaptureManager {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.sources = new Set();
    this.sourceRequestIds = new Map();
    this.desiredSources = new Map();
    this.pendingSources = new Map();
    this.serverReady = false;
    this.windowLoaded = false;
    this.windowReady = false;
    this.initSent = false;
    this.destroyed = false;
    this.captureWindow = null;
    this.captureSocket = null;
    this.restartTimer = null;
    this.restartAttempts = 0;
    this.heartbeatTimer = null;
    this.lastFrameAt = 0;
    this.restoreSourcesAfterRestart = false;
    this.sourceRestoreTimer = null;
    this.sourceRestoreAttempts = 0;
    this.sourceRestoreInFlight = false;
    this.readyWaiters = [];
    this.lastCaptureFailure = null;
    this.socketToken = randomBytes(32).toString('hex');

    this.webSocketServer = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      // Worklet шлёт ровно один кадр 20 мс (stereo s16le) на сообщение; большее
      // сообщение — нарушение протокола, и сокет отбросит его сам.
      maxPayload: PCM_FRAME_BYTES,
      perMessageDeflate: false,
      verifyClient: ({ req }) => {
        try {
          const requestUrl = new URL(req.url, 'http://127.0.0.1');
          return requestUrl.searchParams.get('token') === this.socketToken;
        } catch {
          return false;
        }
      }
    });
    this.webSocketServer.on('connection', socket => {
      if (this.captureSocket && this.captureSocket !== socket && this.captureSocket.readyState === 1) {
        this.captureSocket.close(1012, 'Capture renderer replaced');
      }
      this.captureSocket = socket;
      this.lastFrameAt = Date.now();
      socket.isAlive = true;
      socket.missedPongs = 0;
      socket.on('pong', () => {
        socket.isAlive = true;
        socket.missedPongs = 0;
      });
      socket.on('message', (data, isBinary) => {
        // A replaced renderer may still flush a frame before its close
        // handshake finishes; mixing it into the new stream would splice two
        // audio sources together.
        if (!isBinary || this.destroyed || this.captureSocket !== socket) return;
        this.lastFrameAt = Date.now();
        this.onFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
      });
      socket.on('close', () => {
        if (this.captureSocket === socket) this.captureSocket = null;
      });
      socket.on('error', error => console.error('Audio capture WebSocket error:', error));
    });
    // Пока окно захвата живо, пингуем сокет: потеря pong перезапускает окно.
    this.heartbeatTimer = setInterval(() => {
      this._heartbeatTick();
      this._frameFreshnessTick();
    }, CAPTURE_HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
    this.webSocketServer.once('listening', () => {
      this.serverReady = true;
      this._tryInitializeCaptureWindow();
    });
    this.webSocketServer.on('error', error => {
      console.error('Audio capture WebSocket server error:', error);
      if (!this.windowReady) this._rejectReadyWaiters(error);
    });

    ipcMain.on('capture:ready', this._handleCaptureReady);
    ipcMain.on('capture:error', this._handleCaptureError);
    ipcMain.on('capture:source-started', this._handleSourceStarted);
    ipcMain.on('capture:source-error', this._handleSourceError);
    ipcMain.on('capture:source-ended', this._handleSourceEnded);
    ipcMain.on('capture:source-muted', this._handleSourceMuted);

    this._createCaptureWindow();
  }

  waitUntilReady(timeoutMs = 20_000) {
    if (this.destroyed) return Promise.reject(new Error('Аудиосистема уже закрыта.'));
    if (this.windowReady && this.captureWindow && !this.captureWindow.isDestroyed()) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter(item => item !== waiter);
        const lastFailure = this.lastCaptureFailure?.message
          ? ` Последняя ошибка: ${this.lastCaptureFailure.message}`
          : '';
        reject(new Error(`Скрытое окно аудиозахвата не завершило инициализацию за ${Math.round(timeoutMs / 1000)} секунд. Проверьте загрузку capture.html и AudioWorklet.${lastFailure}`));
      }, timeoutMs);
      this.readyWaiters.push(waiter);
    });
  }

  _resolveReadyWaiters() {
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  _rejectReadyWaiters(error) {
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  // Один тик heartbeat: если на прошлый ping не пришёл pong — сокет half-open,
  // режем его и перезапускаем окно захвата. Иначе audio идёт в никуда молча.
  // Режем только после ДВУХ пропущенных pong подряд: одиночный пропуск бывает,
  // когда главный процесс занят (например, синхронный экспорт базы) и событие
  // pong опаздывает, а ложный рестарт окна сам обрывает звук на время
  // восстановления. Настоящий half-open TCP не отвечает никогда и ловится
  // вторым тиком гарантированно.
  _heartbeatTick() {
    if (this.destroyed) return;
    const socket = this.captureSocket;
    if (!socket || socket.readyState !== 1) return;
    if (socket.isAlive === false) {
      socket.missedPongs = (socket.missedPongs || 0) + 1;
      if (socket.missedPongs < 2) {
        try { socket.ping(); } catch {}
        return;
      }
      console.error('Hjvfy Discord Audio Bot: audio capture WebSocket heartbeat lost; restarting the capture renderer.');
      try { socket.terminate(); } catch {}
      if (this.captureWindow) {
        this._handleCaptureWindowFailure(this.captureWindow, new Error('Audio capture WebSocket heartbeat lost.'));
      }
      return;
    }
    socket.isAlive = false;
    socket.missedPongs = 0;
    try { socket.ping(); } catch {}
  }

  // Watchdog свежести кадров. Тишина дольше CAPTURE_FRAME_STALL_MS при живом
  // сокете означает, что worklet перестал кодировать, и окно захвата
  // перезапускается штатным путём (_handleCaptureWindowFailure → backoff).
  // Стражи важны: в простое кадры останавливаются намеренно — main снял
  // источники, а capture:suspend глушит worklet, — и ложный рестарт только
  // оборвал бы законную тишину.
  _frameFreshnessTick() {
    if (this.destroyed) return;
    if (idleAudioState.suspended) return;
    if (this.sources.size === 0) return;
    const socket = this.captureSocket;
    if (!socket || socket.readyState !== 1) return;
    const silentFor = Date.now() - this.lastFrameAt;
    if (silentFor < CAPTURE_FRAME_STALL_MS) return;
    console.error(`Hjvfy Discord Audio Bot: no audio capture frames for ${Math.round(silentFor / 1000)} s with ${this.sources.size} active source(s); restarting the capture renderer.`);
    this._handleCaptureWindowFailure(this.captureWindow, new Error('Audio capture frames stalled.'));
  }

  _createCaptureWindow() {
    if (this.destroyed || (this.captureWindow && !this.captureWindow.isDestroyed())) return;

    this.windowLoaded = false;
    this.windowReady = false;
    this.initSent = false;

    const captureWindow = new BrowserWindow({
      width: 2,
      height: 2,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'audio', 'capture-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    this.captureWindow = captureWindow;

    captureWindow.webContents.once('did-finish-load', () => {
      if (this.captureWindow !== captureWindow || this.destroyed) return;
      this.windowLoaded = true;
      this._tryInitializeCaptureWindow();
    });
    captureWindow.webContents.on('render-process-gone', (_event, details) => {
      this._handleCaptureWindowFailure(
        captureWindow,
        new Error(`Audio capture renderer stopped: ${details.reason}`)
      );
    });
    captureWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) {
        this._handleCaptureWindowFailure(
          captureWindow,
          new Error(`Audio capture page failed to load (${errorCode}): ${errorDescription}`)
        );
      }
    });
    captureWindow.once('closed', () => {
      if (this.captureWindow !== captureWindow || this.destroyed) return;
      this._handleCaptureWindowFailure(
        captureWindow,
        new Error('Audio capture window closed unexpectedly.')
      );
    });

    captureWindow.loadURL(CAPTURE_URL).catch(error => {
      this._handleCaptureWindowFailure(captureWindow, error);
    });
  }

  _handleCaptureWindowFailure(captureWindow, error) {
    if (this.destroyed || this.captureWindow !== captureWindow) return;

    publishCaptureStatus('recovering', error?.message || String(error));
    console.error('Hjvfy Discord Audio Bot audio capture renderer failed; restarting it:', error);
    // A renderer exit is transient. Keep startup waiters alive while the
    // bounded restart loop recreates the hidden capture window. waitUntilReady
    // still rejects after its overall timeout if recovery never succeeds.
    this.lastCaptureFailure = error;
    this.captureWindow = null;
    this.windowLoaded = false;
    this.windowReady = false;
    this.initSent = false;
    this.restoreSourcesAfterRestart = this.desiredSources.size > 0;
    this.sources.clear();
    this.sourceRequestIds.clear();

    for (const [id, pending] of this.pendingSources) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingSources.delete(id);
    }

    if (this.captureSocket && this.captureSocket.readyState === 1) {
      try { this.captureSocket.close(1012, 'Restarting capture renderer'); } catch {}
    }
    this.captureSocket = null;

    try {
      if (!captureWindow.isDestroyed()) captureWindow.destroy();
    } catch {}

    this._scheduleCaptureWindowRestart(error.message || 'capture renderer failure');
  }

  _scheduleCaptureWindowRestart(reason) {
    if (this.destroyed || this.restartTimer) return;
    const exponent = Math.min(this.restartAttempts, 7);
    const delay = Math.min(CAPTURE_RESTART_MAX_MS, 350 * (2 ** exponent));
    this.restartAttempts += 1;
    console.warn(`Restarting audio capture renderer in ${delay} ms (${reason}).`);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this._createCaptureWindow();
    }, delay);
  }

  _tryInitializeCaptureWindow() {
    if (
      !this.serverReady ||
      !this.windowLoaded ||
      this.initSent ||
      this.destroyed ||
      !this.captureWindow ||
      this.captureWindow.isDestroyed()
    ) return;

    const address = this.webSocketServer.address();
    if (!address || typeof address === 'string') return;

    this.initSent = true;
    this.captureWindow.webContents.send('capture:init', {
      port: address.port,
      token: this.socketToken
    });
  }

  _handleCaptureReady = event => {
    if (event.sender !== this.captureWindow?.webContents || this.destroyed) return;
    publishCaptureStatus('ready');
    this.windowReady = true;
    this.restartAttempts = 0;
    this.lastCaptureFailure = null;
    this._resolveReadyWaiters();

    if (this.restoreSourcesAfterRestart) {
      this.restoreSourcesAfterRestart = false;
      queueMicrotask(() => this._restoreDesiredSources());
    }

    if (idleAudioState.suspended) this.suspendCapture();
  };

  _handleCaptureError = (event, message) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    publishCaptureStatus('failed', message || 'Unknown audio capture initialization error');
    const failedWindow = this.captureWindow;
    this._handleCaptureWindowFailure(
      failedWindow,
      new Error(message || 'Unknown audio capture initialization error')
    );
  };

  _handleSourceStarted = (event, id, requestId) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    const sourceId = Number(id);
    // Источник мог стартовать уже после закрытия вкладки: addSource успел
    // пройти ожидание готовности, хотя stopSource уже удалил его из
    // desiredSources. Такой источник нужно сразу снять, иначе он удержит
    // уничтожаемый WebContents и оставит «зависшую» поверхность вкладки.
    if (!this.desiredSources.has(sourceId)) {
      this.stopSource(sourceId);
      return;
    }
    const pending = this.pendingSources.get(sourceId);
    if (!pending || pending.requestId !== requestId) {
      // A late response from an old request must not revive an ended source.
      this.captureWindow.webContents.send('capture:remove-source', sourceId, requestId);
      return;
    }
    this.sources.add(sourceId);
    this.sourceRequestIds.set(sourceId, requestId);
    if (isWindowAlive() && mainContents().id === sourceId) publishCaptureStatus('connected');
    clearTimeout(pending.timer);
    this.pendingSources.delete(sourceId);
    pending.resolve();
    // Пока источник ждал старта, его громкость могли изменить повторным
    // addSource: желаемое значение уже новое, а capture-окну ушло старое.
    const desired = this.desiredSources.get(sourceId);
    if (desired && desired.gain !== pending.gain) {
      this.captureWindow.webContents.send('capture:set-source-gain', sourceId, desired.gain);
    }
    const startedBinding = browserAudioBindings.get(sourceId);
    if (startedBinding) {
      if (startedBinding.stableTimer) clearTimeout(startedBinding.stableTimer);
      startedBinding.stableTimer = setTimeout(() => {
        startedBinding.stableTimer = null;
        startedBinding.reconnectAttempts = 0;
      }, BROWSER_AUDIO_STABLE_MS);
      if (isWindowAlive()) {
        mainContents().send('audio-capture:source-restored', sourceId);
      }
    }
  };

  _handleSourceError = (event, id, requestId, message) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    const sourceId = Number(id);
    const isLocalSource = isWindowAlive() && mainContents().id === sourceId;
    const pending = this.pendingSources.get(sourceId);
    if (pending && pending.requestId === requestId) {
      clearTimeout(pending.timer);
      this.pendingSources.delete(sourceId);
      pending.reject(new Error(message || `Unable to capture audio source ${sourceId}`));
    } else if (this.sourceRequestIds.get(sourceId) !== requestId) {
      return;
    }
    this.sources.delete(sourceId);
    this.sourceRequestIds.delete(sourceId);
    if (isLocalSource) {
      publishCaptureStatus('failed', message || 'Local audio source failed');
      queueLocalAudioCaptureRetry(mainContents(), 350);
    }
    const failedBinding = browserAudioBindings.get(sourceId);
    if (failedBinding) {
      scheduleBrowserAudioReconnect(failedBinding, 'capture-source-error');
    }
  };

  _handleSourceEnded = (event, id, requestId) => {
    if (event.sender !== this.captureWindow?.webContents) return;
    const sourceId = Number(id);
    if (this.sourceRequestIds.get(sourceId) !== requestId) return;
    if (isWindowAlive() && mainContents().id === sourceId) {
      publishCaptureStatus('failed', 'Local audio source ended');
    }
    this.sources.delete(sourceId);
    this.sourceRequestIds.delete(sourceId);
    if (isWindowAlive()) {
      mainContents().send('audio-capture:source-ended', sourceId);
      if (mainContents().id === sourceId) {
        queueLocalAudioCaptureRetry(mainContents(), 350);
      }
    }
    const endedBinding = browserAudioBindings.get(sourceId);
    if (endedBinding) {
      if (endedBinding.stableTimer) {
        clearTimeout(endedBinding.stableTimer);
        endedBinding.stableTimer = null;
      }
      endedBinding.reconnectAttempts += 1;
      scheduleBrowserAudioReconnect(endedBinding, 'capture-track-ended');
    }
  };

  // capture-preload сообщает об устойчиво заглушённой дорожке: Chromium помечает
  // трек вкладки mute, когда звук перестаёт идти. Мут может быть кратковременным
  // (переподключение источника, смена устройства), поэтому renderer отправляет
  // сигнал только после грейс-периода. Политика восстановления: трогаем источник
  // лишь тогда, когда звук обязан быть прямо сейчас — локальный плеер играет
  // или вкладка в состоянии воспроизведения; иначе mute — законное состояние
  // (пауза, тишина) и мы его не трогаем.
  _handleSourceMuted = (event, id, requestId) => {
    if (event.sender !== this.captureWindow?.webContents || this.destroyed) return;
    const sourceId = Number(id);
    if (!this.desiredSources.has(sourceId)) return;
    if (this.sourceRequestIds.get(sourceId) !== requestId) return;

    if (isWindowAlive() && mainContents().id === sourceId) {
      console.warn(`Hjvfy Discord Audio Bot: local audio capture source ${sourceId} is persistently muted.`);
      if (idleAudioState.localPlaying) {
        this.stopSource(sourceId, { keepDesired: true });
        queueLocalAudioCaptureRetry(mainContents(), 350);
      }
      return;
    }

    const mutedBinding = browserAudioBindings.get(sourceId);
    if (mutedBinding && mutedBinding.playing) {
      console.warn(`Hjvfy Discord Audio Bot: browser audio capture source ${sourceId} is persistently muted while the tab is playing.`);
      mutedBinding.reconnectAttempts += 1;
      this.stopSource(sourceId, { keepDesired: true });
      scheduleBrowserAudioReconnect(mutedBinding, 'capture-track-muted');
      return;
    }

    console.info(`Hjvfy Discord Audio Bot: audio capture source ${sourceId} is muted (not playing; nothing to do).`);
  };

  async _restoreDesiredSources() {
    if (this.destroyed || !this.windowReady || this.sourceRestoreInFlight) return;
    this.sourceRestoreInFlight = true;
    let failed = false;
    try {
      for (const [id, desired] of this.desiredSources) {
        if (!desired.contents || desired.contents.isDestroyed()) {
          this.stopSource(id);
          continue;
        }
        if (this.sources.has(id) || this.pendingSources.has(id)) continue;
        try {
          await this.addSource(desired.contents, desired.gain);
          console.info(`Restored audio capture for WebContents ${id}.`);
        } catch (error) {
          failed = true;
          console.error(`Could not restore audio capture for WebContents ${id}:`, error.message || error);
        }
      }
    } finally {
      this.sourceRestoreInFlight = false;
    }

    if (!failed || this.destroyed || !this.desiredSources.size) {
      this.sourceRestoreAttempts = 0;
      if (this.sourceRestoreTimer) clearTimeout(this.sourceRestoreTimer);
      this.sourceRestoreTimer = null;
      return;
    }

    if (!this.sourceRestoreTimer) {
      const delay = Math.min(5_000, 500 * (2 ** Math.min(this.sourceRestoreAttempts, 4)));
      this.sourceRestoreAttempts += 1;
      this.sourceRestoreTimer = setTimeout(() => {
        this.sourceRestoreTimer = null;
        this._restoreDesiredSources();
      }, delay);
      console.warn(`Retrying audio sources after capture restart in ${delay} ms.`);
    }
  }

  async addSource(sourceContents, gain = 1) {
    if (!sourceContents || sourceContents.isDestroyed()) {
      throw new Error('Источник аудио уже закрыт.');
    }

    const id = Number(sourceContents.id);
    const normalizedGain = clampGain(gain);
    // Запись хранится по ссылке: stopSource удаляет её, а повторный addSource
    // для того же id создаёт новую. Сравнение после ожидания отменяет именно
    // этот запуск, не затрагивая более новый.
    const desired = { contents: sourceContents, gain: normalizedGain };
    this.desiredSources.set(id, desired);
    await this.waitUntilReady();

    // Пока запрос ждал готовности, окно могло упасть или аудиосистема
    // закрыться: тогда captureWindow null, и обращение к нему ниже упало бы
    // TypeError вместо понятной ошибки.
    if (this.destroyed || !this.captureWindow || this.captureWindow.isDestroyed()) {
      throw new Error('Аудиосистема уже закрыта.');
    }

    // Пока ждали готовности capture-окна, вкладку могли закрыть. stopSource
    // удаляет desiredSources, но не может отменить addSource, который ещё не
    // дошёл до pendingSources: без этой проверки источник стартовал бы уже
    // после закрытия вкладки и удерживал её WebContents.
    if (this.desiredSources.get(id) !== desired) return;

    // Простой мог начаться, пока окно просыпалось после рестарта. Источник
    // остаётся в desiredSources и поднимется на resume, но во время простоя
    // захват не должен включаться: иначе AudioContext снова заработает и окно
    // будет вхолостую кодировать тишину.
    if (idleAudioState.suspended) return;

    if (sourceContents.isDestroyed()) {
      this.desiredSources.delete(id);
      throw new Error('Источник аудио закрылся во время подключения.');
    }
    if (this.sources.has(id)) {
      this.setGain(id, normalizedGain);
      return;
    }

    const existingPending = this.pendingSources.get(id);
    if (existingPending) return existingPending.promise;

    const mediaSourceId = sourceContents.getMediaSourceId(this.captureWindow.webContents);
    const requestId = randomUUID();
    let resolvePending;
    let rejectPending;
    const promise = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const timer = setTimeout(() => {
      const pending = this.pendingSources.get(id);
      if (!pending || pending.promise !== promise) return;
      this.pendingSources.delete(id);
      rejectPending(new Error('Не удалось получить аудиопоток вкладки за 10 секунд.'));
      try { this.captureWindow?.webContents.send('capture:remove-source', id, requestId); } catch {}
    }, 10_000);

    this.pendingSources.set(id, {
      requestId,
      gain: normalizedGain,
      resolve: resolvePending,
      reject: rejectPending,
      timer,
      promise
    });
    try {
      this.captureWindow.webContents.send('capture:add-source', {
        id,
        requestId,
        mediaSourceId,
        gain: normalizedGain
      });
    } catch (error) {
      clearTimeout(timer);
      this.pendingSources.delete(id);
      rejectPending(error);
    }
    return promise;
  }

  stopSource(id, { keepDesired = false } = {}) {
    const sourceId = Number(id);
    if (!keepDesired) this.desiredSources.delete(sourceId);
    this.sources.delete(sourceId);
    this.sourceRequestIds.delete(sourceId);
    const pending = this.pendingSources.get(sourceId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingSources.delete(sourceId);
      if (keepDesired) pending.resolve();
      else pending.reject(new Error('Захват аудио отменён.'));
    }
    if (!this.destroyed && this.captureWindow && !this.captureWindow.isDestroyed() && this.windowReady) {
      this.captureWindow.webContents.send('capture:remove-source', sourceId);
    }
  }

  // Останавливает активный захват, но помнит, какие источники должны звучать:
  // после resumeCapture() они поднимаются заново через restoreDesiredSources().
  releaseLiveSources() {
    for (const sourceId of [...this.sources]) this.stopSource(sourceId, { keepDesired: true });
    for (const sourceId of [...this.pendingSources.keys()]) this.stopSource(sourceId, { keepDesired: true });
  }

  restoreDesiredSources() {
    if (this.destroyed || !this.desiredSources.size) return;
    this._restoreDesiredSources();
  }

  suspendCapture() {
    if (this.destroyed || !this.captureWindow || this.captureWindow.isDestroyed() || !this.windowReady) return;
    this.captureWindow.webContents.send('capture:suspend');
  }

  resumeCapture() {
    if (this.destroyed || !this.captureWindow || this.captureWindow.isDestroyed() || !this.windowReady) return;
    this.captureWindow.webContents.send('capture:resume');
  }

  setGain(id, value) {
    const sourceId = Number(id);
    const normalizedGain = clampGain(value);
    const desired = this.desiredSources.get(sourceId);
    if (desired) desired.gain = normalizedGain;
    if (!this.sources.has(sourceId) || this.destroyed || !this.windowReady) return;
    this.captureWindow.webContents.send('capture:set-source-gain', sourceId, normalizedGain);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sourceRestoreTimer) {
      clearTimeout(this.sourceRestoreTimer);
      this.sourceRestoreTimer = null;
    }

    for (const [id, pending] of this.pendingSources) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Приложение закрывается.'));
      this.pendingSources.delete(id);
    }
    this._rejectReadyWaiters(new Error('Приложение закрывается.'));

    ipcMain.removeListener('capture:ready', this._handleCaptureReady);
    ipcMain.removeListener('capture:error', this._handleCaptureError);
    ipcMain.removeListener('capture:source-started', this._handleSourceStarted);
    ipcMain.removeListener('capture:source-error', this._handleSourceError);
    ipcMain.removeListener('capture:source-ended', this._handleSourceEnded);
    ipcMain.removeListener('capture:source-muted', this._handleSourceMuted);

    try { if (this.captureSocket && this.captureSocket.readyState === 1) this.captureSocket.close(1001, 'Application closing'); } catch {}
    this.captureSocket = null;
    this.sources.clear();
    this.sourceRequestIds.clear();
    this.desiredSources.clear();
    try { this.webSocketServer.close(); } catch {}
    try { if (this.captureWindow && !this.captureWindow.isDestroyed()) this.captureWindow.destroy(); } catch {}
    this.captureWindow = null;
  }
}

function createCaptureManager(onFrame) {
  const manager = new AudioCaptureManager(onFrame);
  setCaptureManager(manager);
  return manager;
}

// Повторный подъём после destroy: на darwin закрытое окно не завершает
// приложение, и при следующем activate main.js пересоздаёт менеджер вместе
// с новым окном. Живой менеджер возвращается как есть.
function ensureCaptureManager(onFrame) {
  const manager = getCaptureManager();
  if (manager && !manager.destroyed) return manager;
  return createCaptureManager(onFrame);
}

function isRegisteredAudioSource(contents) {
  if (!contents || contents.isDestroyed()) return false;
  const sourceId = Number(contents.id);
  const desired = getCaptureManager()?.desiredSources?.get(sourceId);
  if (!desired || desired.contents?.id !== sourceId) return false;

  // Electron's permission callbacks can expose a wrapper whose identity is
  // not the same JS object retained by the capture manager.
  const registeredContents = webContents.fromId(sourceId);
  if (!registeredContents || registeredContents !== desired.contents || registeredContents.isDestroyed()) {
    return false;
  }
  if (registeredContents === mainContents()) return true; // local file player
  try {
    return registeredContents.getType() === 'webview' &&
      browserAudioBindings.has(sourceId) &&
      registeredContents.hostWebContents === mainContents();
  } catch {
    return false;
  }
}

module.exports = {
  AudioCaptureManager,
  createCaptureManager,
  ensureCaptureManager,
  isRegisteredAudioSource
};