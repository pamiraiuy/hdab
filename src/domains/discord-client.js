/**
 * Домен Discord-клиента.
 *
 * Владеет сессией дискорда и её токенами, очередью операций (вход и
 * подключение не пересекаются), отменой и загрузкой списка серверов для
 * панели настроек. Голос и статусы живут в discord-voice.
 */

const { Client, GatewayIntentBits, ChannelType, PermissionFlagsBits } = require('discord.js');
const { discordConnectError } = require('./errors.js');
const { loadDiscordProfile, saveDiscordProfile } = require('./settings.js');
const { DISCORD_DISCOVERY_TIMEOUT_MS, DISCORD_REST_OPTIONS } = require('../constants.js');

// --- Состояние сессии ---
let discordClient = null;
// Токен, которым аутентифицирован конкретный клиент: discord.js хранит его во
// внутреннем поле client.token, поэтому полагаться на него нельзя.
const discordClientTokens = new WeakMap();
function rememberDiscordClientToken(client, token) {
  if (client) discordClientTokens.set(client, cleanDiscordToken(token));
}
function discordClientToken(client) {
  return client ? (discordClientTokens.get(client) || '') : '';
}

// Снимает текущий клиент и закрывает его соединение. Ожидание не используется:
// destroy() может ждать закрытия websocket, а событие терминальное.
function detachDiscordClient() {
  const client = discordClient;
  discordClient = null;
  if (!client || typeof client.destroy !== 'function') return;
  Promise.resolve()
    .then(() => client.destroy())
    .catch(() => {});
}

let discordGeneration = 0;
let discordOperationQueue = Promise.resolve();
let discordConnectController = null;

let discordDiscoveryController = null;


function queueDiscordOperation(operation) {
  const result = discordOperationQueue.then(operation);
  discordOperationQueue = result.catch(() => {});
  return result;
}

function cancelDiscordConnect() {
  discordGeneration += 1;
  if (discordConnectController) {
    const cancellation = new Error('Подключение к Discord отменено.');
    cancellation.code = 'discordConnectCancelled';
    discordConnectController.abort(cancellation);
    discordConnectController = null;
  }
  return discordGeneration;
}

function waitForDiscordOperation(operation, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw signal.reason;
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function cleanDiscordToken(value) {
  let token = String(value || '').trim();
  token = token.replace(/^["']|["']$/g, '').trim();
  if (/^bot\s+/i.test(token)) token = token.replace(/^bot\s+/i, '').trim();
  return token;
}


function discordTokenInvalidError() {
  return discordConnectError(
    'discordTokenInvalid',
    'Discord отклонил токен. Проверь, что скопирован токен бота, а не приложения.'
  );
}


// Ошибки REST дискорда приходят с числовым кодом и английским текстом. Наружу
// такие ошибки уходят только своими локализованными кодами: иначе интерфейс
// показывает сырой номер (429, 50001) вместо перевода.
const DISCORD_DISCOVERY_PASSTHROUGH_CODES = new Set([
  'discordDiscoveryCancelled',
  'discordDiscoveryTimeout',
  'provideToken',
  'discordTokenInvalid',
  'guildOrChannelNotFound'
]);

function rethrowDiscordDiscoveryError(error) {
  const code = error?.code;
  if (typeof code === 'string' && DISCORD_DISCOVERY_PASSTHROUGH_CODES.has(code)) throw error;
  throw discordConnectError(
    'discordDiscoveryFailed',
    `Не удалось получить список серверов: ${error.message || error}`
  );
}


async function ensureDiscordPermissionRoles(guild, member, wait) {
  const complete = () => {
    const cache = guild.roles?.cache;
    const valid = id => cache?.get(id)?.permissions != null;
    return Boolean(member && Array.isArray(member._roles) && valid(guild.id) && member._roles.every(valid));
  };
  if (!complete() && typeof guild.roles?.fetch === 'function') {
    await wait(() => guild.roles.fetch());
  }
  if (!complete()) {
    throw discordConnectError(
      'discordLookupFailed',
      'Не удалось получить роли бота для проверки прав канала. Попробуй ещё раз.'
    );
  }
}


// Порядок голосовых каналов как в официальном клиенте Discord: сверху вниз.
// Каналы без категории всегда стоят над всеми категориями, затем идут сами
// категории по своей позиции, а внутри категории — каналы по своей позиции.
// Discord позиции категорий и каналов нумерует раздельно, поэтому одной
// rawPosition мало: без категории канал с позицией 10 всё равно выше категории 0.
function compareDiscordSnowflakes(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left === right) return 0;
  try {
    const leftId = BigInt(left);
    const rightId = BigInt(right);
    return leftId < rightId ? -1 : 1;
  } catch {
    return left < right ? -1 : 1;
  }
}

function discordVoiceChannelOrderKey(channel, categoryPositions) {
  // parentId без известной категории не должен теряться: такие каналы уходят
  // в конец, чтобы не ломать известный порядок.
  const parentId = channel.parentId ? String(channel.parentId) : '';
  const categorized = Boolean(parentId);
  return {
    uncategorized: categorized ? 1 : 0,
    categoryPosition: categorized
      ? (categoryPositions.has(parentId) ? categoryPositions.get(parentId) : Number.MAX_SAFE_INTEGER)
      : -1,
    categoryId: parentId,
    position: Number(channel.rawPosition) || 0,
    id: String(channel.id || '')
  };
}

function compareDiscordVoiceChannels(a, b) {
  if (a.uncategorized !== b.uncategorized) return a.uncategorized - b.uncategorized;
  if (a.categoryPosition !== b.categoryPosition) return a.categoryPosition - b.categoryPosition;
  if (a.categoryId !== b.categoryId) return compareDiscordSnowflakes(a.categoryId, b.categoryId);
  if (a.position !== b.position) return a.position - b.position;
  return compareDiscordSnowflakes(a.id, b.id);
}

function abortDiscordDiscovery() {
  if (!discordDiscoveryController) return;
  const cancellation = discordConnectError('discordDiscoveryCancelled', 'Получение списка серверов отменено.');
  const controller = discordDiscoveryController;
  controller.abort(cancellation);
  return controller.cleanup;
}

// Список серверов и каналы читаются разными запросами: панель настроек
// сначала показывает серверы, а каналы загружает только для выбранного.
async function readDiscordGuildList(client, wait, signal, { needChannels = false } = {}) {
  let guilds = [...client.guilds.cache.values()];
  if (!guilds.length) {
    try {
      guilds = [...(await wait(() => client.guilds.fetch())).values()];
    } catch (error) {
      rethrowDiscordDiscoveryError(error);
    }
  }
  const resolved = [];
  for (const guild of guilds) {
    // READY кладёт в кэш только id сервера: имя и каналы приходят позже с
    // GUILD_CREATE. Заглушку нельзя показывать в списке — вместо названия
    // получился бы ID, поэтому догружаем полный объект.
    if (guild.name && (!needChannels || guild.channels)) {
      resolved.push(guild);
      continue;
    }
    try {
      resolved.push(await wait(() => client.guilds.fetch({ guild: guild.id, force: true })));
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      console.warn(`Could not fetch guild ${guild.id} for discovery:`, error);
    }
  }
  return resolved;
}

async function readDiscordGuildVoiceChannels(guild, wait, signal) {
  let channels = guild.channels?.cache;
  if (channels && !channels.size && typeof guild.channels?.fetch === 'function') {
    try {
      await wait(() => guild.channels.fetch());
      channels = guild.channels.cache;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      console.warn(`Could not fetch channels for guild ${guild.id}:`, error);
    }
  }
  if (!channels) return [];

  let me = guild.members?.me || null;
  if (!me && typeof guild.members?.fetchMe === 'function') {
    try {
      me = await wait(() => guild.members.fetchMe());
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      console.warn(`Could not fetch the bot member for guild ${guild.id}:`, error);
    }
  }

  let rolesReady = false;
  try {
    await ensureDiscordPermissionRoles(guild, me, wait);
    rolesReady = true;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    console.warn(`Could not fetch permission roles for guild ${guild.id}:`, error);
  }

  const voiceChannels = [];
  const orderKeys = new Map();
  // Позиции категорий: категории лежат в том же кеше каналов, а голосовые
  // каналы ссылаются на них через parentId. Собираем заранее, чтобы
  // сортировать группы каналов так же, как это делает клиент Discord.
  const categoryPositions = new Map();
  for (const channel of channels.values()) {
    if (channel.type === ChannelType.GuildCategory) {
      categoryPositions.set(String(channel.id), Number(channel.rawPosition) || 0);
    }
  }
  for (const channel of channels.values()) {
    if (channel.type !== ChannelType.GuildVoice) continue;

    let permissions = null;
    let permissionsUnknown = !rolesReady;
    try {
      if (rolesReady && typeof channel.permissionsFor === 'function') {
        permissions = channel.permissionsFor(me);
      }
    } catch (error) {
      console.warn(`Could not compute permissions for channel ${channel.id}:`, error);
      permissionsUnknown = true;
    }
    const has = flag => Boolean(permissions && permissions.has(flag));
    const view = has(PermissionFlagsBits.ViewChannel);
    const connect = has(PermissionFlagsBits.Connect);
    const speak = has(PermissionFlagsBits.Speak);
    const full = channel.full === true;
    // Discord пускает в заполненный канал того, у кого есть право
    // перемещения участников, поэтому лимит учитываем только без него.
    const canBypassLimit = has(PermissionFlagsBits.MoveMembers);
    const reasons = [];
    // Непроверенные права — не отсутствие прав: иначе канал выглядит
    // навсегда недоступным из-за разовой ошибки запроса ролей.
    if (permissionsUnknown) reasons.push('permissionsUnknown');
    if (!view) reasons.push('noView');
    if (!connect) reasons.push('noConnect');
    if (!speak) reasons.push('noSpeak');
    if (full && !canBypassLimit) reasons.push('full');

    voiceChannels.push({
      id: channel.id,
      name: channel.name || channel.id,
      parentId: channel.parentId || '',
      parentName: channel.parent?.name || '',
      position: Number(channel.rawPosition) || 0,
      userLimit: Number(channel.userLimit) || 0,
      full,
      permissions: { view, connect, speak },
      available: reasons.length === 0,
      unavailableReasons: reasons
    });
    orderKeys.set(String(channel.id), discordVoiceChannelOrderKey(channel, categoryPositions));
  }
  // Сортировка по порядку официального клиента: каналы без категории сверху,
  // затем категории по позиции, внутри категории — по позиции канала.
  voiceChannels.sort((a, b) => compareDiscordVoiceChannels(
    orderKeys.get(String(a.id)),
    orderKeys.get(String(b.id))
  ));
  return voiceChannels;
}

// Reads the guild and voice channel list for the settings picker. It never
// writes the profile: only a successful voice connection may do that.

async function runDiscordDiscoverySession(details = {}, operation) {
  let token = cleanDiscordToken(details.token);
  const previousCleanup = abortDiscordDiscovery();
  const controller = new AbortController();
  let finishCleanup;
  controller.cleanup = new Promise(resolve => { finishCleanup = resolve; });
  discordDiscoveryController = controller;
  const { signal } = controller;
  const wait = operation => waitForDiscordOperation(operation, signal);
  let timeoutTimer = null;
  let temporaryClient = null;

  try {
    await wait(() => previousCleanup);
    timeoutTimer = setTimeout(() => {
      const timeout = discordConnectError(
        'discordDiscoveryTimeout',
        'Истекло время получения списка серверов (20 секунд).'
      );
      controller.abort(timeout);
    }, DISCORD_DISCOVERY_TIMEOUT_MS);

    if (!token) {
      const saved = await wait(() => loadDiscordProfile());
      if (!saved.ok || !saved.found || !saved.token) {
        throw discordConnectError(
          'provideToken',
          saved.message || 'Вставь токен бота или восстанови доступ к сохранённому токену.'
        );
      }
      token = cleanDiscordToken(saved.token);
    }

    // Reuse only the session authenticated with the requested token.
    let client = discordClient && discordClientToken(discordClient) === token
      ? discordClient
      : null;
    if (!client) {
      temporaryClient = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
        rest: { ...DISCORD_REST_OPTIONS }
      });
      client = temporaryClient;
      try {
        await wait(() => temporaryClient.login(token));
        rememberDiscordClientToken(temporaryClient, token);
      } catch (error) {
        if (
          error?.code === 'TokenInvalid' ||
          error?.code === 'TokenMissing' ||
          /invalid token/i.test(String(error?.message || ''))
        ) {
          throw discordTokenInvalidError();
        }
        throw error;
      }
    }

    const payload = await operation({ client, wait, signal });

    // Токен подтверждён успешной загрузкой серверов — сохраняем его сразу,
    // не дожидаясь голосового подключения. Сервер и канал не пишем: ID в базу
    // не попадают, как и в connect-потоке.
    try {
      await saveDiscordProfile({
        token,
        botTag: client.user?.tag || client.user?.username || ''
      });
    } catch (error) {
      // Список серверов уже загружен: сбой записи не должен его отменять.
      console.warn('Discord servers loaded, but the token could not be saved:', error);
    }

    return {
      ok: true,
      botTag: client.user?.tag || '',
      ...payload
    };
  } catch (error) {
    if (signal.aborted && signal.reason) throw signal.reason;
    rethrowDiscordDiscoveryError(error);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (temporaryClient) {
      try {
        await temporaryClient.destroy();
      } catch {}
    }
    finishCleanup();
    if (discordDiscoveryController === controller) discordDiscoveryController = null;
  }
}

async function discoverDiscordGuilds(details = {}) {
  // По умолчанию каналы НЕ загружаются: панель настроек запрашивает их
  // отдельно для выбранного сервера. Прежний вызов «список вместе с
  // каналами» теперь должен передавать includeChannels: true явно.
  const includeChannels = details.includeChannels === true;
  return runDiscordDiscoverySession(details, async ({ client, wait, signal }) => {
    const guilds = await readDiscordGuildList(client, wait, signal, { needChannels: includeChannels });
    const resultGuilds = [];
    for (const guild of guilds) {
      const channels = includeChannels
        ? await readDiscordGuildVoiceChannels(guild, wait, signal)
        : [];
      // В полном режиме серверы без голосовых каналов пропускаются, как и
      // раньше. В быстром режиме список серверов от каналов не зависит.
      if (includeChannels && !channels.length) continue;
      resultGuilds.push({
        id: guild.id,
        name: guild.name || guild.id,
        channels
      });
    }
    resultGuilds.sort((a, b) => a.name.localeCompare(b.name));
    return {
      guilds: resultGuilds,
      message: resultGuilds.length
        ? ''
        : 'Бот не добавлен ни на один сервер или на серверах нет голосовых каналов.'
    };
  });
}

async function discoverDiscordChannels(details = {}) {
  const guildId = String(details.guildId || '').trim();
  if (!guildId) {
    throw discordConnectError('guildOrChannelNotFound', 'Сервер или канал не найден.');
  }
  return runDiscordDiscoverySession(details, async ({ client, wait, signal }) => {
    let guild = client.guilds.cache.get(guildId) || null;
    // Заглушка из READY содержит только id: полный объект нужен и для имени,
    // и для загрузки каналов, поэтому догружаем его при отсутствии name.
    if (!guild?.name) {
      try {
        guild = await wait(() => client.guilds.fetch({ guild: guildId, force: true }));
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (
          error?.code === 10004 ||
          error?.code === 'GuildNotFound' ||
          /unknown guild/i.test(String(error?.message || ''))
        ) {
          throw discordConnectError('guildOrChannelNotFound', 'Сервер или канал не найден.');
        }
        throw error;
      }
    }
    if (!guild) {
      throw discordConnectError('guildOrChannelNotFound', 'Сервер или канал не найден.');
    }
    const channels = await readDiscordGuildVoiceChannels(guild, wait, signal);
    return {
      guild: {
        id: guild.id,
        name: guild.name || guild.id,
        channels
      },
      message: channels.length
        ? ''
        : 'Бот не добавлен ни на один сервер или на серверах нет голосовых каналов.'
    };
  });
}


// --- Экспорт ---
// Функции и состояние, которыми пользуется connect-путь и IPC-слой main.js.
module.exports = {
  cleanDiscordToken,
  discordTokenInvalidError,
  ensureDiscordPermissionRoles,
  discoverDiscordGuilds,
  discoverDiscordChannels,
  abortDiscordDiscovery,
  queueDiscordOperation,
  cancelDiscordConnect,
  waitForDiscordOperation,
  rememberDiscordClientToken,
  detachDiscordClient,
  DISCORD_DISCOVERY_PASSTHROUGH_CODES,
  getDiscordClient: () => discordClient,
  setDiscordClient: client => { discordClient = client; },
  getDiscordGeneration: () => discordGeneration,
  getDiscordConnectController: () => discordConnectController,
  setDiscordConnectController: controller => { discordConnectController = controller; }
};
