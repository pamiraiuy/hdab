/**
 * Домен Discord-голоса.
 *
 * Владеет голосовым соединением, плеером и Opus-конвейером: захваченный PCM
 * кодируется и уходит в Discord. Восстановление соединения и конвейера,
 * кики/переносы и завершение сессии. Connect-путь main.js управляет
 * доменом через API и передаёт статусы и хук простоя инъекциями.
 */

const prism = require('prism-media');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  VoiceConnectionStatus,
  entersState
} = require('@discordjs/voice');
const {
  detachDiscordClient,
  getDiscordClient,
  setDiscordClient,
  getDiscordGeneration,
  abortDiscordDiscovery,
  cancelDiscordConnect,
  queueDiscordOperation
} = require('./discord-client.js');
const {
  SAMPLE_RATE,
  CHANNELS,
  OPUS_FRAME_SAMPLES,
  PCM_FRAME_BYTES,
  OPUS_MAX_MISSED_FRAMES,
  MAX_OPUS_RECOVERY_ATTEMPTS,
  BOT_REMOVED_FROM_CHANNEL_MESSAGE
} = require('../constants.js');

// --- Инъекции из main-процесса ---
// Статусы уходят в окно и остаются в main.js: publishDiscordState и
// resetDiscordState используют win. Хук простоя приходит из аудио-домена.
let publishDiscordState = () => {};
let resetDiscordState = () => {};
let getIdleState = () => ({ suspended: false });
function setStatusHooks(hooks = {}) {
  if (hooks.publishDiscordState) publishDiscordState = hooks.publishDiscordState;
  if (hooks.resetDiscordState) resetDiscordState = hooks.resetDiscordState;
}
function setIdleHooks(hooks = {}) {
  if (hooks.getIdleState) getIdleState = hooks.getIdleState;
}
// Параметры кодека для музыки. Без явной настройки libopus работает на своих
// авто-дефолтах, что для музыки занижено; 128 кбит/с — потолок, который
// пропускает prism-media и который штатно доставляет голос Discord. FEC
// (in-band redundancy) и PLP=10% помогают на плохих каналах: действуют в
// SILK/гибридном режиме, в чистом CELT безвредны.
function configureOpusEncoder(encoder) {
  try {
    if (typeof encoder.setBitrate === 'function') encoder.setBitrate(128_000);
    if (typeof encoder.setFEC === 'function') encoder.setFEC(true);
    if (typeof encoder.setPLP === 'function') encoder.setPLP(0.1);
  } catch (error) {
    // Неудачное выставление CTL не должно ронять подключение: работаем на дефолтах.
    console.warn('Unable to apply Opus encoder settings; keeping library defaults:', error?.message || error);
  }
}

// --- Статус голосового соединения ---
function publishReconnecting() {
  publishDiscordState({
    phase: 'error',
    code: 'botReconnecting',
    message: 'Соединение с Discord потеряно. Нажми «Подключить бота», чтобы подключиться снова.',
    audio: 'failed'
  });
}

// --- Состояние сессии ---
// Канал текущей сессии: имя уходит в статусы, id участвует в проверке кика.
let currentChannel = null;
let voiceConnection = null;
let audioPlayer = null;
let opusEncoder = null;
let firstPcmFrameLogged = false;
let blockedPcmEncoder = null;
let opusPipelineRecoveryTimer = null;
// Счётчик ограничивает ПОСЛЕДОВАТЕЛЬНЫЕ неудачи восстановления: успешное
// восстановление обнуляет бюджет, поэтому долгая здоровая сессия не копит
// сбои за час. Терминальная opusError наступает только после
// MAX_OPUS_RECOVERY_ATTEMPTS неудач подряд.
let opusPipelineRecoveryAttempts = 0;
let opusPipelineGeneration = 0;
let discordDisconnecting = false;
// Кик/перенос уже обработаны: повторный вход в обработчик не нужен.
let voiceSessionTerminated = false;
const readyVoiceConnections = new WeakSet();
let lastExternalVoiceEnd = null;

function onPcmFrame(frame) {
  if (!opusEncoder || opusEncoder.destroyed || getIdleState().suspended) return;

  // Worklet присылает ровно один кадр 20 мс на сообщение сокета (maxPayload на
  // стороне приёма тот же), поэтому принимаем только кадры ровно PCM_FRAME_BYTES:
  // составное сообщение не должно попадать в Opus-энкодер частями.
  if (!Buffer.isBuffer(frame) || frame.length !== PCM_FRAME_BYTES) {
    console.warn(`Ignoring invalid capture frame: ${Buffer.isBuffer(frame) ? `${frame.length} bytes` : typeof frame} (expected ${PCM_FRAME_BYTES})`);
    return;
  }

  const encoder = opusEncoder;
  if (blockedPcmEncoder === encoder) return;
  if (!firstPcmFrameLogged) {
    firstPcmFrameLogged = true;
    console.info('Hjvfy Discord Audio Bot: first PCM audio frame reached the Discord encoder.');
  }

  // A false return still accepts this frame. Drop subsequent live frames until
  // drain so a stalled voice connection cannot accumulate minutes of audio.
  if (!encoder.write(frame)) {
    blockedPcmEncoder = encoder;
    encoder.once('drain', () => {
      if (blockedPcmEncoder === encoder) blockedPcmEncoder = null;
    });
  }
}


function attachVoiceConnectionMonitoring(connection) {
  const generation = getDiscordGeneration();
  if (connection.state.status === VoiceConnectionStatus.Ready) readyVoiceConnections.add(connection);
  connection.on('stateChange', (_oldState, newState) => {
    if (generation !== getDiscordGeneration() || voiceConnection !== connection || discordDisconnecting) return;
    if (newState.status === VoiceConnectionStatus.Ready) {
      readyVoiceConnections.add(connection);
      const channelName = currentChannel?.name || '';
      publishDiscordState({
        phase: 'connected',
        code: 'botConnected',
        args: { channel: channelName },
        message: `Бот подключён к голосовому каналу ${channelName}.`,
        audio: 'ok',
        attempt: 0
      });
    } else if (newState.status === VoiceConnectionStatus.Disconnected) {
      if (!readyVoiceConnections.has(connection)) return;
      publishDiscordState({
        phase: 'error',
        code: 'voiceLost',
        message: 'Голосовое соединение потеряно. Нажми «Подключить бота», чтобы подключиться снова.',
        audio: 'failed'
      });
    } else if (
      newState.status === VoiceConnectionStatus.Connecting ||
      newState.status === VoiceConnectionStatus.Signalling
    ) {
      const recovering = readyVoiceConnections.has(connection);
      if (recovering) {
        // Библиотека сама пытается восстановить кратковременный сбой; если
        // соединение окончательно потеряно, пользователь может подключиться вручную.
        publishReconnecting();
        return;
      }
      publishDiscordState({
        phase: 'joining',
        code: 'voiceConnecting',
        args: { channel: currentChannel?.name || '' },
        message: 'Подключение к голосовому каналу…'
      });
    } else if (newState.status === VoiceConnectionStatus.Destroyed) {
      disposeOpusPipeline();
      const player = audioPlayer;
      audioPlayer = null;
      voiceConnection = null;
      try { player?.stop(true); } catch {}
      publishDiscordState({
        phase: 'error',
        code: 'voiceConnectionClosed',
        message: 'Голосовое соединение закрыто. Подключи бота заново.',
        audio: 'failed'
      });
    }
  });
  connection.on('error', error => {
    if (generation !== getDiscordGeneration() || voiceConnection !== connection || discordDisconnecting) return;
    console.error('Discord voice connection error:', error);
    if (!readyVoiceConnections.has(connection)) return;
    // Ошибка без смены состояния не раскрывает фатальность; следующий переход
    // состояния сообщит, восстановилось соединение или нет.
    publishReconnecting();
  });
}

function attachDiscordClientMonitoring(client, generation) {
  const isCurrent = () => generation === getDiscordGeneration() &&
    getDiscordClient() === client &&
    !discordDisconnecting;

  client.on('error', error => {
    if (!isCurrent()) return;
    console.error('Discord client error:', error);
    if (!voiceConnection || !readyVoiceConnections.has(voiceConnection)) return;
    publishDiscordState({
      phase: 'error',
      code: 'discordError',
      args: { error: error.message || String(error) },
      message: `Ошибка Discord: ${error.message || error}`
    });
  });

  client.on('invalidated', () => {
    if (!isCurrent()) return;
    if (voiceSessionTerminated) return;
    voiceSessionTerminated = true;
    lastExternalVoiceEnd = {
      code: 'discordSessionInvalidated',
      args: {},
      message: 'Сессия Discord недействительна. Подключи бота заново.'
    };
    disposeOpusPipeline();
    const player = audioPlayer;
    audioPlayer = null;
    try { player?.stop(true); } catch {}
    try { voiceConnection?.destroy(); } catch {}
    voiceConnection = null;
    currentChannel = null;
    // Сессия недействительна: держать её открытой нельзя, иначе следующий
    // запрос списка серверов попытается переиспользовать мёртвый клиент.
    detachDiscordClient();
    publishDiscordState({
      phase: 'error',
      code: 'discordSessionInvalidated',
      args: {},
      message: 'Сессия Discord недействительна. Подключи бота заново.',
      audio: 'failed',
      attempt: 0
    });
  });

  client.on('shardDisconnect', (_event, _shardId) => {
    if (!isCurrent() || !voiceConnection || !readyVoiceConnections.has(voiceConnection)) return;
    publishReconnecting();
  });

  client.on('shardResume', () => {
    if (!isCurrent()) return;
    if (voiceConnection?.state.status === VoiceConnectionStatus.Ready) {
      const channelName = currentChannel?.name || '';
      publishDiscordState({
        phase: 'connected',
        code: 'botConnected',
        args: { channel: channelName },
        message: `Бот подключён к голосовому каналу ${channelName}.`,
        audio: 'ok'
      });
    }
  });

  client.on('voiceStateUpdate', (oldState, newState) => {
    if (!isCurrent()) return;
    if (!client.user || newState.id !== client.user.id) return;
    if (oldState.channelId === newState.channelId) return;
    // Only react to leaving the channel this session actually joined. The
    // initial join moves the bot from null to the target channel.
    if (!currentChannel?.id || oldState.channelId !== currentChannel.id) return;
    if (voiceSessionTerminated) return;

    voiceSessionTerminated = true;
    disposeOpusPipeline();
    try { audioPlayer?.stop(true); } catch {}
    try { voiceConnection?.destroy(); } catch {}
    voiceConnection = null;
    audioPlayer = null;
    // Канал сессии обнуляется: иначе следующий voiceStateUpdate с тем же id
    // прошёл бы проверку «бота выкинуло из нашего канала» и сработал повторно.
    currentChannel = null;
    // Кик и перенос завершают сессию: клиент закрывается, чтобы не оставаться
    // в сети с «мёртвым» токеном и не ломать следующую загрузку серверов.
    detachDiscordClient();

    if (!newState.channelId) {
      lastExternalVoiceEnd = {
        code: 'botKickedFromChannel',
        args: {},
        message: BOT_REMOVED_FROM_CHANNEL_MESSAGE
      };
      publishDiscordState({
        phase: 'error',
        code: 'botKickedFromChannel',
        args: {},
        message: BOT_REMOVED_FROM_CHANNEL_MESSAGE,
        audio: 'failed'
      });
      return;
    }

    // Целевой канал не важен: трансляция останавливается в любом случае.
    lastExternalVoiceEnd = {
      code: 'botMovedToChannel',
      args: {},
      message: BOT_REMOVED_FROM_CHANNEL_MESSAGE
    };
    publishDiscordState({
      phase: 'error',
      code: 'botMovedToChannel',
      args: {},
      message: BOT_REMOVED_FROM_CHANNEL_MESSAGE,
      audio: 'failed'
    });
  });
}

function disposeOpusPipeline() {
  opusPipelineGeneration += 1;
  if (opusPipelineRecoveryTimer) clearTimeout(opusPipelineRecoveryTimer);
  opusPipelineRecoveryTimer = null;
  const encoder = opusEncoder;
  opusEncoder = null;
  blockedPcmEncoder = null;
  try { if (encoder && !encoder.destroyed) encoder.destroy(); } catch {}
}

// Первый new prism.opus.Encoder() в процессе оплачивает одноразовую
// инициализацию нативного кодировщика (десятки миллисекунд по замеру).
// Прогрев при старте переносит эту стоимость с пути подключения: к моменту
// готовности голоса создание энкодера занимает доли миллисекунды.
function warmUpOpusEncoder() {
  try {
    const warm = new prism.opus.Encoder({
      rate: SAMPLE_RATE,
      channels: CHANNELS,
      frameSize: OPUS_FRAME_SAMPLES
    });
    configureOpusEncoder(warm);
    warm.destroy();
  } catch (error) {
    // Не критично: при подключении createOpusPipeline повторит попытку и
    // вернёт понятную ошибку, если нативный модуль недоступен.
    console.warn('Hjvfy Discord Audio Bot: Opus encoder warm-up skipped:', error.message || error);
  }
}

function createOpusPipeline() {
  if (!audioPlayer) throw new Error('Discord audio player ещё не создан.');
  disposeOpusPipeline();
  const generation = opusPipelineGeneration;
  firstPcmFrameLogged = false;

  // prism-media forwards standard Transform stream options to Node's Transform.
  // The encoder queue absorbs short main-process scheduling spikes without
  // changing the 20 ms PCM/Opus frame size or the audio sample rate.
  let encoder;
  try {
    encoder = new prism.opus.Encoder({
      rate: SAMPLE_RATE,
      channels: CHANNELS,
      frameSize: OPUS_FRAME_SAMPLES,
      writableHighWaterMark: PCM_FRAME_BYTES * 12,
      readableHighWaterMark: 32
    });
  } catch (error) {
    const causeMessage = error && error.message ? error.message : String(error);
    const installError = new Error(
      `Не удалось загрузить нативный кодировщик @discordjs/opus@0.11.0. Выполни npm install, затем npm run rebuild:opus и перезапусти Hjvfy Discord Audio Bot. Причина: ${causeMessage}`,
      { cause: error }
    );
    console.error('Hjvfy Discord Audio Bot native Opus initialization failed:', error && error.stack ? error.stack : error);
    throw installError;
  }

  // Настройки качают реальную битрейт-часть соединения: применяем их и к
  // боевому энкодеру, как к прогревочному.
  configureOpusEncoder(encoder);

  // Hjvfy Discord Audio Bot intentionally supports only the native encoder. Do not silently
  // accept another backend even if one is installed transitively.
  const encoderBackend = prism.opus.Encoder.type;
  if (encoderBackend !== '@discordjs/opus') {
    encoder.destroy();
    throw new Error(
      `Hjvfy Discord Audio Bot requires @discordjs/opus@0.11.0; detected Opus backend: ${encoderBackend || 'unknown'}.`
    );
  }
  console.info('Hjvfy Discord Audio Bot: native Opus backend active (@discordjs/opus).');

  // Kenku FM hands the encoder stream itself to the voice player: one Opus
  // packet per 20 ms, no second buffering stage, no startup prebuffer.
  opusEncoder = encoder;

  const onPipelineError = error => {
    if (generation !== opusPipelineGeneration || opusEncoder !== encoder) return;
    console.error('Opus audio pipeline error:', error);
    scheduleOpusPipelineRecovery(error.message || 'Opus pipeline error');
  };
  const onPipelineClosed = () => {
    if (generation !== opusPipelineGeneration || opusEncoder !== encoder || discordDisconnecting) return;
    scheduleOpusPipelineRecovery('Opus stream closed unexpectedly');
  };
  encoder.on('error', onPipelineError);
  encoder.once('close', onPipelineClosed);

  const resource = createAudioResource(encoder, { inputType: StreamType.Opus });

  audioPlayer.play(resource);
  console.info('Hjvfy Discord Audio Bot: Discord audio pipeline started (direct Opus encoder stream).');
  // Пока источников нет, плеер стоит на паузе: тишина не кодируется и не
  // копится в очереди энкодера до первого звука.
  if (getIdleState().suspended) {
    try { audioPlayer.pause(); } catch {}
  }
}

function scheduleOpusPipelineRecovery(reason) {
  if (discordDisconnecting || !audioPlayer || !voiceConnection || opusPipelineRecoveryTimer) return;
  // Бюджет — последовательные неудачи: прежний таймер «стабильности» обнулял
  // счётчик через 30 с, и в долгой сессии восстановление циклилось вечно.
  if (opusPipelineRecoveryAttempts >= MAX_OPUS_RECOVERY_ATTEMPTS) {
    publishDiscordState({
      phase: 'error',
      code: 'opusError',
      message: 'Ошибка аудиокодирования Opus. Переподключи бота к Discord.',
      audio: 'failed'
    });
    console.error('Opus recovery attempts exhausted:', reason);
    return;
  }

  const delay = Math.min(5_000, 500 * (2 ** opusPipelineRecoveryAttempts));
  opusPipelineRecoveryTimer = setTimeout(() => {
    opusPipelineRecoveryTimer = null;
    if (discordDisconnecting || !audioPlayer || !voiceConnection) return;
    opusPipelineRecoveryAttempts += 1;
    try {
      createOpusPipeline();
      // The voice connection is the authority on whether audio can be sent.
      // An encoder restart while voice is Disconnected must not claim success.
      if (voiceConnection.state.status === VoiceConnectionStatus.Ready) {
        // Конвейер подтверждён работающим: следующий сбой получает полный
        // бюджет попыток, а не продолжение старого счёта.
        opusPipelineRecoveryAttempts = 0;
        const channelName = currentChannel?.name || '';
        publishDiscordState({
          phase: 'connected',
          code: 'audioChannelRestored',
          args: { channel: channelName },
          message: `Аудиоканал Discord восстановлен. Бот в канале ${channelName}.`,
          audio: 'ok'
        });
      } else {
        publishDiscordState({
          phase: 'joining',
          code: 'voiceConnecting',
          args: { channel: currentChannel?.name || '' },
          message: 'Подключение к голосовому каналу…',
          audio: 'recovering'
        });
      }
    } catch (error) {
      console.error(`Opus recovery ${opusPipelineRecoveryAttempts} failed:`, error);
      scheduleOpusPipelineRecovery(error.message || reason);
    }
  }, delay);
}


function disconnectDiscord() {
  abortDiscordDiscovery();
  const generation = cancelDiscordConnect();
  voiceSessionTerminated = false;
  return queueDiscordOperation(async () => {
    await disposeDiscordSession();
    lastExternalVoiceEnd = null;
    if (generation === getDiscordGeneration()) {
      resetDiscordState();
      publishDiscordState({
        phase: 'disconnected',
        code: 'botDisconnected',
        message: 'Бот отключён.',
        audio: 'idle'
      });
    }
  });
}

async function disposeDiscordSession() {
  discordDisconnecting = true;
  try {
    opusPipelineRecoveryAttempts = 0;
    disposeOpusPipeline();

    const player = audioPlayer;
    const connection = voiceConnection;
    const client = getDiscordClient();
    audioPlayer = null;
    voiceConnection = null;
    setDiscordClient(null);

    try { if (player) player.stop(true); } catch {}
    try { if (connection) connection.destroy(); } catch {}
    if (client) {
      // ws may wait 30 seconds for a close handshake; detached clients must not
      // block cancellation or the next session while that handshake finishes.
      let destroyTimer;
      try {
        await Promise.race([
          Promise.resolve().then(() => client.destroy()),
          new Promise(resolve => { destroyTimer = setTimeout(resolve, 2_000); })
        ]);
      } catch {} finally {
        clearTimeout(destroyTimer);
      }
    }
  } finally {
    discordDisconnecting = false;
  }
}


// Создание плеера и голосового соединения вынесено из connect-обработчика:
// состояние принадлежит домену, обработчик остаётся тонким.
async function joinVoiceSession({ guild, channel, wait, signal, armJoinDeadline }) {
  audioPlayer = createAudioPlayer({ behaviors: { maxMissedFrames: OPUS_MAX_MISSED_FRAMES } });
  audioPlayer.on('error', error => {
    console.error('Discord audio player error:', error);
    scheduleOpusPipelineRecovery(error.message || 'Discord audio player error');
  });
  audioPlayer.on('stateChange', (oldState, newState) => {
    if (newState.status === 'buffering' && oldState.status !== 'buffering') {
      console.warn('Hjvfy Discord Audio Bot: Discord player is buffering; waiting for Opus packets.');
    }
    if (
      newState.status === 'idle' &&
      oldState.status !== 'idle' &&
      opusEncoder && !discordDisconnecting
    ) {
      scheduleOpusPipelineRecovery('Discord audio player became idle unexpectedly');
    }
  });

  const config = {
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false
  };
  const connection = joinVoiceChannel(config);
  voiceConnection = connection;
  attachVoiceConnectionMonitoring(connection);
  connection.subscribe(audioPlayer);
  // Канал сессии: имя уходит в статусы, id участвует в проверке кика.
  currentChannel = { id: channel.id, name: channel.name || channel.id };
  armJoinDeadline();
  await wait(() => entersState(connection, VoiceConnectionStatus.Ready, signal));
  return connection;
}

// Флаг завершения сессии сбрасывает connect-путь перед новой попыткой.
function resetVoiceSessionFlags() {
  voiceSessionTerminated = false;
}

// Причина внешнего завершения сбрасывается внутри очереди операций: преамбула
// connect-обработчика выполняется синхронно раньше, чем отклонение предыдущей
// попытки дочитает причину (отмена бустит поколение микрозадачей).
function clearLastExternalVoiceEnd() {
  lastExternalVoiceEnd = null;
}

// Хук аудио-домена: простой плеера при простое захвата и продолжение после.
function pausePlayer() {
  try { if (audioPlayer && audioPlayer.state.status !== 'idle') audioPlayer.pause(); } catch {}
}
function resumePlayer() {
  try { if (audioPlayer && audioPlayer.state.status === 'paused') audioPlayer.unpause(); } catch {}
}

// --- Экспорт ---
module.exports = {
  setStatusHooks,
  setIdleHooks,
  onPcmFrame,
  warmUpOpusEncoder,
  createOpusPipeline,
  disposeDiscordSession,
  disconnectDiscord,
  attachDiscordClientMonitoring,
  joinVoiceSession,
  resetVoiceSessionFlags,
  clearLastExternalVoiceEnd,
  pausePlayer,
  resumePlayer,
  getLastExternalVoiceEnd: () => lastExternalVoiceEnd,
  getVoiceConnection: () => voiceConnection
};
