const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const source = fs.readFileSync(require('node:path').join(__dirname, '../../src/main.js'), 'utf8');
const voiceSource = fs.readFileSync(require('node:path').join(__dirname, '../../src/domains/discord-voice.js'), 'utf8');
const connectSource = fs.readFileSync(require('node:path').join(__dirname, '../../src/domains/discord-connect.js'), 'utf8');
const constantsSource = fs.readFileSync(require('node:path').join(__dirname, '../../src/constants.js'), 'utf8');

// Значения берутся из исходника: иначе тест слепнет к их изменению.
const BOT_REMOVED_FROM_CHANNEL_MESSAGE = constantsSource
  .match(/const BOT_REMOVED_FROM_CHANNEL_MESSAGE = (.*);/)[1];
// Значения с разделителем разрядов (20_000): [^;]+ берёт их целиком.
const timeoutOf = name => constantsSource.match(new RegExp(`const ${name} = ([^;]+);`))[1];
// REST-опции клиента объявлены в constants.js: vm-срез connect-потока не
// включает require, поэтому константа подставляется в контекст из источника.
const DISCORD_REST_OPTIONS = vm.runInNewContext(`(${constantsSource.match(/const DISCORD_REST_OPTIONS = (\{[^;]+\});/)[1]})`);
const PHASE_TIMEOUTS = ['DISCORD_AUTH_TIMEOUT_MS', 'DISCORD_LOOKUP_TIMEOUT_MS', 'DISCORD_VOICE_JOIN_TIMEOUT_MS']
  .map(name => `const ${name} = ${timeoutOf(name)};`).join('\n    ');

// Нарезка домена голоса: состояние сессии, мониторинг и завершение.
function voiceBlock(start, end) {
  const from = voiceSource.indexOf(start);
  const to = voiceSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in discord-voice: ${start}`);
  return voiceSource.slice(from, to);
}

// Нарезка исходника с проверкой границ: переименованный маркер роняет тест,
// а не оставляет пустой срез, который «исполняется» вхолостую.
function _block(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries: ${start}`);
  return source.slice(from, to);
}

function harness(harnessOptions = {}) {
  const handlers = new Map();
  const clients = [];
  const statuses = [];
  const patches = [];
  const saves = [];
  const timers = [];
  const connections = [];
  let enterStateImpl = async () => {};
  let saveError = null;
  const sender = {};
  const state = {
    phase: 'disconnected',
    code: '',
    args: {},
    message: '',
    guild: null,
    channel: null,
    audio: 'idle',
    attempt: 0,
    maxAttempts: 3
  };

  class Client extends EventEmitter {
    constructor() {
      super();
      clients.push(this);
      this.user = { id: 'bot', username: 'Bot' };
      this.destroyed = false;
      this.guilds = {
        fetch: async () => ({
          id: 'guild',
          name: 'Guild',
          roles: { cache: new Map([['guild', { permissions: 7 }]]) },
          members: { me: { id: 'bot', _roles: [] }, fetch: async () => ({ id: 'bot', _roles: [] }) },
          voiceAdapterCreator: {},
          channels: {
            fetch: async () => ({
              id: 'channel',
              type: 2,
              name: 'test',
              full: false,
              userLimit: 0,
              permissionsFor: () => ({ has: () => true })
            })
          }
        })
      };
    }
    login() {
      return new Promise((resolve, reject) => {
        this.finishLogin = resolve;
        this.failLogin = reject;
      });
    }
    async destroy() {
      this.destroyed = true;
    }
  }

  const context = vm.createContext({
    AbortController,
    Promise,
    Error,
    String,
    console,
    Client,
    setTimeout: callback => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => {},
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    win: { webContents: sender },
    GatewayIntentBits: {},
    ChannelType: { GuildVoice: 2, GuildStageVoice: 13 },
    PermissionFlagsBits: { ViewChannel: 1, Connect: 2, Speak: 4 },
    VoiceConnectionStatus: {
      Ready: 'ready',
      Disconnected: 'disconnected',
      Connecting: 'connecting',
      Signalling: 'signalling',
      Destroyed: 'destroyed'
    },
    discordState: state,
    // Guard окна и статусный слой уехали в domains/app-window.js.
    isTrustedWindowSender: () => true,
    getDiscordState: () => state,
    publishDiscordState: patch => {
      Object.assign(state, patch);
      patches.push(patch);
      statuses.push([patch.phase, patch.message, patch]);
    },
    resetDiscordState: () => {
      Object.assign(state, {
        phase: 'disconnected',
        code: '',
        args: {},
        message: '',
        guild: null,
        channel: null,
        audio: 'idle',
        attempt: 0
      });
    },
    discordConnectError: (code, message, args = {}) => Object.assign(new Error(message), { code, args }),
    attachVoiceConnectionMonitoring: () => {},
    scheduleOpusPipelineRecovery: () => {},
    createOpusPipeline: () => {},
    createAudioPlayer: () => ({ on() {}, play() {}, pause() {}, stop() {} }),
    joinVoiceChannel: () => {
      const connection = {
        state: { status: 'ready' },
        subscribe() {},
        destroy() {
          connection.destroyed = true;
        },
        destroyed: false,
        joinConfig: { channelId: 'channel' }
      };
      connections.push(connection);
      return connection;
    },
    entersState: (...args) => enterStateImpl(...args),
    createAudioResource: () => ({}),
    StreamType: { Opus: 'opus' },
    saveDiscordProfile: async payload => {
      if (saveError) throw saveError;
      saves.push(payload);
    },
    loadDiscordProfile: async () => ({ ok: true, found: false }),
    disposeOpusPipeline: () => {},
    sendDiscordStatus: (...args) => statuses.push(args),
    OPUS_MAX_MISSED_FRAMES: 3000,
    DISCORD_REST_OPTIONS,
    shutdownStarted: false
  });

  // Объявления таймаутов connect-пути остались в main.js.
  // Объявления таймаутов уехали в constants.js: их отдает PHASE_TIMEOUTS.
  // Завершение сессии и мониторинг клиента живут в домене голоса.
  const disconnect = voiceBlock('function disconnectDiscord() {', '// --- Экспорт ---');
  const clientMonitoring = voiceBlock('function attachDiscordClientMonitoring(', 'function disposeOpusPipeline(');
  // Состояние сессии и её помощники живут в domains/discord-client: срез
  // даёт функции вместе с их объявлениями (discordGeneration,
  // discordOperationQueue, discordConnectController, discordDiscoveryController).
  const clientSource = fs.readFileSync(require('node:path').join(__dirname, '../../src/domains/discord-client.js'), 'utf8');
  const clientBlock = (start, end) => {
    const from = clientSource.indexOf(start);
    const to = clientSource.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `Missing source boundaries in discord-client: ${start}`);
    return clientSource.slice(from, to);
  };
  const clientTokenHelpers = clientBlock('const discordClientTokens = new WeakMap();', 'function cleanDiscordToken(');
  // Статус потери соединения объявлен отдельно от состояния голосовой сессии.
  const voiceStatus = voiceBlock('// --- Статус голосового соединения ---', '// --- Состояние сессии ---');
  // Состояние голосовой сессии одним срезом: объявления приходят из домена.
  // Окончание среза: onPcmFrame идёт сразу за состоянием сессии.
  const voiceState = voiceBlock('let currentChannel = null;', 'function onPcmFrame(');
  const tokenHelpers = clientBlock('function cleanDiscordToken(', 'function abortDiscordDiscovery(');
  const discoveryAbort = clientBlock('function abortDiscordDiscovery(', 'async function discoverDiscordGuilds(');
  // Поток подключения живёт в domains/discord-connect.js: guard источника и
  // проверка завершения остались в main.js, поэтому тест зовёт connectDiscord
  // напрямую. Срез начинается с инъекций: connectDiscord берёт статусный
  // слой и guard завершения из этого же блока файла.
  const connectFn = connectSource.slice(
    connectSource.indexOf('let shutdownGuard = () => false;'),
    connectSource.indexOf('\nmodule.exports')
  );
  const connectCallable = `${connectFn}\nglobalThis.connectDiscord = connectDiscord;`;
  vm.runInContext(
    `let discordClient = null;
    const BOT_REMOVED_FROM_CHANNEL_MESSAGE = ${BOT_REMOVED_FROM_CHANNEL_MESSAGE};

    // Аксессоры состояния сессии (API домена). Переменные, к которым они
    // обращаются, объявляются срезом clientTokenHelpers ниже.
    const getDiscordClient = () => discordClient;
    const setDiscordClient = client => { discordClient = client; };
    const getDiscordGeneration = () => discordGeneration;
    const getDiscordConnectController = () => discordConnectController;
    const setDiscordConnectController = controller => { discordConnectController = controller; };
    // Завершение спрашивается через инъекцию: срезconnect-потока объявляет
    // shutdownGuard сам, а setShutdownGuard ниже связывает его с context.
    // Голосовая сессия принадлежит домену: connect-путь работает через его API.
    // Аксессоры состояния — экспорт домена; сами joinVoiceSession,
    // resetVoiceSessionFlags и clearLastExternalVoiceEnd приходят в срез disconnect.
    const getVoiceConnection = () => voiceConnection;
    const getLastExternalVoiceEnd = () => lastExternalVoiceEnd;
    ${PHASE_TIMEOUTS}
    ${clientTokenHelpers}
${voiceStatus}\n${voiceState}\n${disconnect}\n${clientMonitoring}\n${tokenHelpers}\n${discoveryAbort}\n${connectCallable}`,
    context
  );
  // Проводка инъекций повторяет main.js: домен получает слой статусов и
  // guard завершения после загрузки. Деструктуризация слоя статусов через
  // Proxy ломала ровно этот шаг (захваченные no-op заглушки), поэтому тест
  // обязан идти через настоящий setStatusLayer, а не через глобали VM.
  vm.runInContext(
    'setShutdownGuard(() => shutdownStarted);' +
    ' setStatusLayer({ publishDiscordState, resetDiscordState, getDiscordState });',
    context
  );
  // Заглушка закрытия клиента изолирует guards завершения сессии от проверки
  // поколения (isCurrent): без неё дубликат блокируется уже мёртвым клиентом.
  if (harnessOptions.disableDetach) {
    vm.runInContext('detachDiscordClient = function () {};', context);
  }

  return {
    clients,
    statuses,
    patches,
    saves,
    connections,
    state,
    connect: (details = { token: 'token', guildId: 'guild', channelId: 'channel' }) =>
      vm.runInContext('connectDiscord', context)(details),
    disconnect: () => vm.runInContext('disconnectDiscord()', context),
    expire: () => {
      const pending = timers.splice(0);
      for (const callback of pending) callback();
    },
    beginShutdown: () => {
      context.shutdownStarted = true;
    },
    setEnterState: implementation => {
      enterStateImpl = implementation;
    },
    setSaveError: error => {
      saveError = error;
    }
  };
}

async function flush() {
  for (let index = 0; index < 40; index++) await Promise.resolve();
}

test('shutdown rejects new and queued connections before creating a client', async () => {
  const stopped = harness();
  stopped.beginShutdown();
  assert.equal((await stopped.connect()).ok, false);
  assert.equal(stopped.clients.length, 0);

  const queued = harness();
  const connecting = queued.connect();
  queued.beginShutdown();
  assert.equal((await connecting).ok, false);
  assert.equal(queued.clients.length, 0);
});

test('disconnect cancels pending login and late completion cannot publish status', async () => {
  const h = harness();
  const connecting = h.connect();
  await flush();
  const old = h.clients[0];
  await h.disconnect();
  assert.equal((await connecting).cancelled, true);
  assert.equal(old.destroyed, true);
  const count = h.statuses.length;
  old.finishLogin();
  old.emit('error', new Error('late old error'));
  await flush();
  assert.equal(h.statuses.length, count);
  assert.equal(h.statuses.at(-1)[0], 'disconnected');
});

test('superseding connection isolates new client from old rejection and errors', async () => {
  const h = harness();
  const first = h.connect();
  await flush();
  const old = h.clients[0];
  const second = h.connect();
  await flush();
  assert.equal((await first).cancelled, true);
  assert.equal(h.clients.length, 2);
  const count = h.statuses.length;
  old.failLogin(new Error('old login failure'));
  old.emit('error', new Error('old gateway failure'));
  await flush();
  assert.equal(h.statuses.length, count);
  assert.notEqual(h.clients[1].destroyed, true);
  await h.disconnect();
  await second;
});

test('auth deadline releases a hung login and destroys its client', async () => {
  const h = harness();
  const connecting = h.connect();
  await flush();
  h.expire();
  const result = await connecting;
  assert.equal(result.ok, false);
  assert.match(result.message, /20/);
  assert.equal(h.clients[0].destroyed, true);
  assert.equal(h.statuses.at(-1)[0], 'error');
});

test('automatic connection preserves an existing profile and reports connected without saving', async () => {
  const h = harness();
  const manual = h.connect({ token: 'original-token', guildId: 'guild', channelId: 'channel', connectionMode: 'manual' });
  await flush();
  h.clients[0].finishLogin();
  assert.equal((await manual).saved, true);
  const originalProfile = { ...h.saves[0] };

  let releaseReady;
  h.setEnterState(() => new Promise(resolve => { releaseReady = resolve; }));
  const automatic = h.connect({ token: 'temporary-token', guildId: 'guild', channelId: 'channel', connectionMode: 'auto' });
  await flush();
  h.clients[1].finishLogin();
  await flush();
  assert.equal(h.saves.length, 1);
  releaseReady();
  const result = await automatic;
  assert.equal(result.ok, true);
  assert.equal(result.saved, false);
  assert.equal(result.code, 'connectedToChannel');
  assert.equal(result.args.channel, 'test');
  assert.equal(h.saves.length, 1, 'automatic mode must never call profile storage');
  assert.deepEqual({ ...h.saves[0] }, originalProfile);
  assert.equal(h.state.phase, 'connected');
  assert.equal(h.state.code, 'connectedToChannel');
  assert.equal(h.state.args.channel, 'test');
  assert.equal(h.state.audio, 'ok');
});

test('legacy callers without a mode save only after the voice connection is Ready', async () => {
  const h = harness();
  let releaseReady;
  h.setEnterState(() => new Promise(resolve => {
    releaseReady = resolve;
  }));

  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  assert.equal(h.saves.length, 0, 'profile must not be saved before Ready');

  releaseReady();
  await flush();
  const result = await connecting;
  assert.equal(result.ok, true);
  assert.equal(result.saved, true);
  assert.equal(h.saves.length, 1);
  // Сервер и канал в базу не пишем: ручной ввод ID — аварийный путь, а
  // сохранённые ID подставлялись бы в поля настроек следующим запуском.
  assert.equal(h.saves[0].guildId, undefined, 'server id must not be persisted');
  assert.equal(h.saves[0].channelId, undefined, 'channel id must not be persisted');
  assert.equal(h.saves[0].guildName, undefined);
  assert.equal(h.saves[0].channelName, undefined);
  assert.equal(h.saves[0].token, 'token', 'the token is still persisted');
  assert.equal(h.saves[0].botTag, 'Bot');
  assert.equal(h.patches.at(-1).code, 'connectedAndSaved');
  assert.equal(h.patches.at(-1).args.channel, 'test');
});

test('a failed voice join does not save a profile', async () => {
  const h = harness();
  h.setEnterState(async () => {
    throw new Error('voice join failed');
  });

  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  const result = await connecting;
  assert.equal(result.ok, false);
  assert.equal(result.saved, false);
  assert.equal(h.saves.length, 0);
  assert.equal(h.patches.at(-1).code, 'discordConnectFailedDetail');
});

test('a profile save failure keeps the connection and reports saved false', async () => {
  const h = harness();
  h.setSaveError(new Error('disk full'));

  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  const result = await connecting;
  assert.equal(result.ok, true);
  assert.equal(result.saved, false);
  assert.equal(h.patches.at(-1).code, 'connectedButNotSaved');
  assert.equal(h.state.phase, 'connected');
});

test('cancellation before Ready does not save a profile', async () => {
  const h = harness();
  h.setEnterState(() => new Promise(() => {}));

  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  assert.equal(h.saves.length, 0);

  const disconnecting = h.disconnect();
  const result = await connecting;
  assert.equal(result.cancelled, true);
  assert.equal(h.saves.length, 0);
  await disconnecting;
});

test('a kick stops the connection instead of following the bot', async () => {
  const h = harness();
  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  assert.equal((await connecting).ok, true);

  const connection = h.connections[0];
  h.clients[0].emit(
    'voiceStateUpdate',
    { id: 'bot', channelId: 'channel' },
    { id: 'bot', channelId: null }
  );

  assert.equal(connection.destroyed, true);
  assert.equal(h.state.phase, 'error');
  assert.equal(h.state.code, 'botKickedFromChannel');
  assert.equal(h.state.audio, 'failed');
});

test('a move destroys the connection and reports the new channel', async () => {
  const h = harness();
  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  assert.equal((await connecting).ok, true);

  const connection = h.connections[0];
  h.clients[0].emit(
    'voiceStateUpdate',
    { id: 'bot', channelId: 'channel' },
    { id: 'bot', channelId: 'other', channel: { id: 'other', name: 'lounge' } }
  );

  assert.equal(connection.destroyed, true);
  assert.equal(h.state.phase, 'error');
  assert.equal(h.state.code, 'botMovedToChannel');
  // Целевой канал не отслеживается: кик и перенос показываются одинаково.
  assert.equal(Object.keys(h.state.args || {}).length, 0);
  assert.equal(
    h.state.message,
    eval(BOT_REMOVED_FROM_CHANNEL_MESSAGE)
  );
});

// A kick that lands while the transport is still negotiating must not be
// reported as a timeout or a generic failure: the external reason wins.
test('a kick during the initial join reports the kick, not a timeout', async () => {
  const h = harness();
  let releaseReady = null;
  h.setEnterState(() => new Promise(resolve => { releaseReady = resolve; }));

  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();

  // The voice connection exists but has not reached Ready yet.
  h.clients[0].emit(
    'voiceStateUpdate',
    { id: 'bot', channelId: 'channel' },
    { id: 'bot', channelId: null }
  );
  releaseReady();

  const result = await connecting;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'botKickedFromChannel');
  assert.equal(h.state.phase, 'error');
  assert.equal(h.connections[0].destroyed, true);
});

// A duplicated voiceStateUpdate must not re-enter the handler. detachDiscordClient
// is stubbed out so the generation guard (isCurrent) cannot be the reason: the
// terminal flag and the cleared session channel must hold on their own.
test('a second voice change after a kick does not republish state', async () => {
  const h = harness({ disableDetach: true });
  const connecting = h.connect();
  await flush();
  h.clients[0].finishLogin();
  await flush();
  assert.equal((await connecting).ok, true);

  h.clients[0].emit(
    'voiceStateUpdate',
    { id: 'bot', channelId: 'channel' },
    { id: 'bot', channelId: null }
  );
  const patchesAfterFirst = h.patches.length;
  const phaseAfterFirst = h.state.phase;
  assert.equal(patchesAfterFirst > 0, true, 'the first kick must publish an error');

  h.clients[0].emit(
    'voiceStateUpdate',
    { id: 'bot', channelId: 'channel' },
    { id: 'bot', channelId: null }
  );
  assert.equal(h.patches.length, patchesAfterFirst, 'a duplicate event must publish nothing');
  assert.equal(h.state.phase, phaseAfterFirst);
});

// Status layer wiring: main.js injects the layer after the module is loaded,
// and connectDiscord must publish its phases through that injected layer.
// The old destructuring through a Proxy froze no-op stubs at load time, so
// authenticating/joining never reached the interface while tests stayed green.
test('the injected status layer receives the authenticating and joining phases', async () => {
  const h = harness();
  const connecting = h.connect();
  await flush();
  assert.equal(
    h.patches.some(patch => patch.phase === 'authenticating'),
    true,
    'authenticating phase must reach the injected status layer'
  );

  h.clients[0].finishLogin();
  await flush();
  assert.equal(
    h.patches.some(patch => patch.phase === 'joining'),
    true,
    'joining phase must reach the injected status layer'
  );

  assert.equal((await connecting).ok, true);
  assert.equal(h.patches.some(patch => patch.phase === 'connected'), true);
  assert.equal(h.state.phase, 'connected');
});
