const { ipcRenderer } = require('electron');

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const OPUS_FRAME_SAMPLES = 960;
// 16 кадров = 320 мс запаса: главный процесс читает сокет синхронно, и разовый
// джанк (например, синхронный export() SQLite при записи базы) не должен ронять
// звук. Кадр всё равно уходит сразу, когда буфер пуст — задержки это не добавляет.
const MAX_SOCKET_BUFFER_BYTES = OPUS_FRAME_SAMPLES * CHANNELS * 2 * 16;

let audioContext = null;
let mixerNode = null;
let pcmNode = null;
let socket = null;
let initializePromise = null;
let isShuttingDown = false;
const sources = new Map();
const sourceRequests = new Map();

// Chromium помечает трек захвата вкладки mute, когда звук перестаёт идти.
// Мут может быть кратковременным (переподключение источника, смена
// устройства), поэтому сигналом становится только устойчивый мут: после
// грейс-периода в main уходит capture:source-muted, а unmute отменяет таймер.
const SOURCE_MUTE_GRACE_MS = 2_000;
const muteTimers = new Map();

function clearMuteTimer(sourceId) {
  const timer = muteTimers.get(sourceId);
  if (timer) {
    clearTimeout(timer);
    muteTimers.delete(sourceId);
  }
}

function noteTrackMuted(sourceId) {
  if (isShuttingDown || muteTimers.has(sourceId)) return;
  muteTimers.set(sourceId, setTimeout(() => {
    muteTimers.delete(sourceId);
    const entry = sources.get(sourceId);
    if (!entry) return;
    // Таймер — лишь подтверждение: источник ещё подключён и хотя бы одна
    // дорожка всё ещё muted.
    if (!entry.stream.getAudioTracks().some(track => track.muted)) return;
    console.warn(`Audio capture source ${sourceId} has been muted for over ${SOURCE_MUTE_GRACE_MS} ms.`);
    ipcRenderer.send('capture:source-muted', sourceId, entry.requestId);
  }, SOURCE_MUTE_GRACE_MS));
}

function clampGain(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : 1;
}

function waitForSocketOpen(ws) {
  return new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Не удалось открыть локальный аудиоканал WebSocket.'));
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Локальный аудиоканал WebSocket закрылся до подключения.'));
    };
    const cleanup = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
    ws.addEventListener('close', onClose, { once: true });
  });
}

async function initialize(port, token) {
  if (initializePromise) return initializePromise;

  initializePromise = (async () => {
    socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    await waitForSocketOpen(socket);
    socket.binaryType = 'arraybuffer';

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) throw new Error('Web Audio API недоступен в этом окне Electron.');

    // Kenku FM uses the 'playback' latency hint: Chromium then runs the
    // render quantum on larger buffers, which avoids the crackle that
    // 'interactive' produces on Windows for tab-capture sources.
    audioContext = new AudioContextClass({
      sampleRate: SAMPLE_RATE,
      latencyHint: 'playback'
    });

    const workletUrl = new URL('./pcm-stream.worklet.js', window.location.href).href;
    await audioContext.audioWorklet.addModule(workletUrl);

    // Every captured tab is connected to this shared mixer. It is not routed
    // to audible speakers; the original tabs continue to play locally.
    mixerNode = audioContext.createGain();
    mixerNode.gain.value = 1;
    mixerNode.channelCount = CHANNELS;
    mixerNode.channelCountMode = 'explicit';
    mixerNode.channelInterpretation = 'speakers';

    pcmNode = new AudioWorkletNode(audioContext, 'pcm-stream', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [CHANNELS],
      channelCount: CHANNELS,
      channelCountMode: 'explicit',
      // A 1920-value ring holds 20 ms of 48 kHz stereo (one Opus frame).
      // Full cycles are dropped while the bounded MessagePort queue is full.
      processorOptions: { bufferSize: OPUS_FRAME_SAMPLES * CHANNELS }
    });

    // Keep the worklet clock running without monitoring the captured signal.
    const silentOutput = audioContext.createGain();
    silentOutput.gain.value = 0;
    mixerNode.connect(pcmNode);
    pcmNode.connect(silentOutput);
    silentOutput.connect(audioContext.destination);

    pcmNode.port.onmessage = event => {
      pcmNode.port.postMessage('frame-consumed');
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount + event.data.byteLength > MAX_SOCKET_BUFFER_BYTES) return;
      try {
        socket.send(event.data);
      } catch (error) {
        console.error('Unable to send PCM frame to the main process:', error);
        ipcRenderer.send('capture:error', error.message || String(error));
      }
    };

    socket.addEventListener('close', () => {
      console.error('HDAB audio WebSocket closed.');
      if (!isShuttingDown) {
        ipcRenderer.send('capture:error', 'Локальный аудиоканал WebSocket неожиданно закрылся.');
      }
    });

    ipcRenderer.send('capture:ready');
    startContextWatchdog();
  })();

  try {
    await initializePromise;
  } catch (error) {
    initializePromise = null;
    ipcRenderer.send('capture:error', error.message || String(error));
    throw error;
  }
}

function removeSource(id, requestId = null) {
  const sourceId = Number(id);
  clearMuteTimer(sourceId);
  if (requestId && sourceRequests.get(sourceId) !== requestId) return;
  sourceRequests.delete(sourceId);
  const entry = sources.get(sourceId);
  if (!entry || (requestId && entry.requestId !== requestId)) return;
  sources.delete(sourceId);

  try { entry.source.disconnect(); } catch {}
  try { entry.gain.disconnect(); } catch {}
  for (const track of entry.stream.getTracks()) {
    try { track.stop(); } catch {}
  }
}

async function addSource({ id, requestId, mediaSourceId, gain = 1 }) {
  if (!audioContext || !mixerNode) throw new Error('Аудиомикшер ещё не готов.');
  const sourceId = Number(id);
  if (!Number.isInteger(sourceId) || typeof requestId !== 'string' || !requestId) {
    throw new Error('Некорректный запрос захвата аудио.');
  }
  removeSource(sourceId);
  sourceRequests.set(sourceId, requestId);

  let stream = null;
  try {
    // This is the same Chromium tab-audio capture path used by Kenku FM:
    // capture a specific WebContents, not a screen/display picker.
    const constraints = {
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: mediaSourceId
        }
      },
      video: false
    };

    stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (isShuttingDown || sourceRequests.get(sourceId) !== requestId) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length || audioTracks.every(track => track.readyState !== 'live')) {
      throw new Error('Chromium не вернул активную аудиодорожку для вкладки.');
    }

    await audioContext.resume();
    if (isShuttingDown || sourceRequests.get(sourceId) !== requestId) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    if (stream.getAudioTracks().every(track => track.readyState !== 'live')) {
      throw new Error('Аудиодорожка вкладки завершилась во время подключения.');
    }
    const source = audioContext.createMediaStreamSource(stream);
    const gainNode = audioContext.createGain();
    gainNode.gain.setValueAtTime(clampGain(gain), audioContext.currentTime);

    source.connect(gainNode);
    gainNode.connect(mixerNode);
    sources.set(sourceId, { requestId, stream, source, gain: gainNode });

    for (const track of audioTracks) {
      track.addEventListener('ended', () => {
        const current = sources.get(sourceId);
        if (current && current.stream === stream && current.requestId === requestId) {
          removeSource(sourceId, requestId);
          ipcRenderer.send('capture:source-ended', sourceId, requestId);
        }
      }, { once: true });
      track.addEventListener('mute', () => noteTrackMuted(sourceId));
      track.addEventListener('unmute', () => clearMuteTimer(sourceId));
    }

    ipcRenderer.send('capture:source-started', sourceId, requestId);
  } catch (error) {
    if (sourceRequests.get(sourceId) === requestId) sourceRequests.delete(sourceId);
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
    }
    throw error;
  }
}

function setSourceGain(id, value) {
  const entry = sources.get(Number(id));
  if (!entry || !audioContext) return;
  const now = audioContext.currentTime;
  entry.gain.gain.cancelScheduledValues(now);
  entry.gain.gain.setValueAtTime(clampGain(value), now);
}

ipcRenderer.on('capture:init', (_event, { port, token }) => {
  initialize(port, token).catch(error => console.error('Audio capture init failed:', error));
});

ipcRenderer.on('capture:add-source', (_event, payload) => {
  addSource(payload).catch(error => {
    const errorName = String(error?.name || 'Error');
    const errorMessage = String(error?.message || error || 'Unknown capture error');
    const diagnostic = error?.constraint
      ? `${errorName}: ${errorMessage} (constraint: ${error.constraint})`
      : `${errorName}: ${errorMessage}`;
    console.error(`Unable to capture WebContents ${payload?.id}: ${diagnostic}`, error);
    // В UI уходит само сообщение: runtimeMessage переводит его по таблице.
    // Диагностика с именем класса ошибки остаётся только в логе — с префиксом
    // «Error: …» правило перевода не сработало бы.
    ipcRenderer.send('capture:source-error', payload?.id, payload?.requestId, errorMessage);
  });
});

ipcRenderer.on('capture:remove-source', (_event, id, requestId) => {
  // A request-specific removal must not tear down a newer capture for the same
  // WebContents. Calls without requestId are explicit stop-all operations.
  removeSource(id, requestId || null);
});

ipcRenderer.on('capture:set-source-gain', (_event, id, value) => {
  setSourceGain(id, value);
});

// Простой: главный процесс останавливает захват, когда ничего не звучит.
// suspend() останавливает AudioWorklet, поэтому кадры PCM перестают приходить.
ipcRenderer.on('capture:suspend', () => {
  if (!audioContext || audioContext.state !== 'running') return;
  audioContext.suspend().catch(error => {
    console.warn('Unable to suspend audio capture:', error);
  });
});

ipcRenderer.on('capture:resume', () => {
  if (!audioContext || audioContext.state !== 'suspended') return;
  audioContext.resume().catch(error => {
    console.warn('Unable to resume audio capture:', error);
  });
});

// Chromium может приостановить audio-часы скрытого окна самостоятельно
// (hidden-страница без жеста пользователя). Тогда кадры перестают идти, а
// heartbeat сокета продолжает отвечать — в Discord тихо, хотя вкладка играет,
// и никто этого не замечает. Watchdog будит контекст, пока источники подключены;
// при штатном простое main снял источники до capture:suspend, поэтому suspend
// простоя watchdog не отменяет.
const CAPTURE_CONTEXT_WATCHDOG_MS = 5_000;
let contextWatchdogTimer = null;
function startContextWatchdog() {
  if (contextWatchdogTimer) return;
  contextWatchdogTimer = setInterval(() => {
    if (isShuttingDown || !audioContext) return;
    if (audioContext.state === 'suspended' && sources.size > 0) {
      audioContext.resume().catch(error => {
        console.warn('Unable to resume the audio capture context:', error);
      });
    }
    // Страховка на случай пропущенных mute-событий: периодическая проверка
    // ловит устойчивый мут так же, как и слушатели на дорожках.
    for (const [id, entry] of sources) {
      const tracks = entry.stream.getAudioTracks();
      if (tracks.length && tracks.every(track => track.muted)) noteTrackMuted(id);
    }
  }, CAPTURE_CONTEXT_WATCHDOG_MS);
}


window.addEventListener('beforeunload', () => {
  isShuttingDown = true;
  if (contextWatchdogTimer) clearInterval(contextWatchdogTimer);
  contextWatchdogTimer = null;
  for (const id of [...sources.keys()]) removeSource(id);
  try { if (audioContext) audioContext.close(); } catch {}
  try { if (socket) socket.close(); } catch {}
});
