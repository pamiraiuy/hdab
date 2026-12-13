/**
 * Домен подключения к Discord.
 *
 * Весь поток: токен (или сохранённый профиль) → сервер и канал → права →
 * голосовое соединение → сохранение профиля → Opus-конвейер. Отмена и
 * таймауты фаз живут здесь; guard IPC и проверка завершения — в main.js.
 * Статусы приходят инъекцией из домена окна.
 */

const { Client, GatewayIntentBits, ChannelType, PermissionFlagsBits } = require('discord.js');
const { VoiceConnectionStatus } = require('@discordjs/voice');
const { discordConnectError } = require('./errors.js');
const {
  abortDiscordDiscovery,
  cancelDiscordConnect,
  queueDiscordOperation,
  waitForDiscordOperation,
  getDiscordGeneration,
  getDiscordConnectController,
  setDiscordConnectController,
  getDiscordClient,
  setDiscordClient,
  cleanDiscordToken,
  discordTokenInvalidError,
  ensureDiscordPermissionRoles,
  rememberDiscordClientToken
} = require('./discord-client.js');
const {
  resetVoiceSessionFlags,
  attachDiscordClientMonitoring,
  joinVoiceSession,
  getLastExternalVoiceEnd,
  clearLastExternalVoiceEnd,
  getVoiceConnection,
  createOpusPipeline,
  disposeDiscordSession
} = require('./discord-voice.js');
const { loadDiscordProfile, saveDiscordProfile } = require('./settings.js');
const {
  DISCORD_AUTH_TIMEOUT_MS,
  DISCORD_LOOKUP_TIMEOUT_MS,
  DISCORD_VOICE_JOIN_TIMEOUT_MS,
  DISCORD_REST_OPTIONS
} = require('../constants.js');

// --- Инъекции из main-процесса ---
let shutdownGuard = () => false;
// Слой статусов — изменяемый объект, и все вызовы идут через statusLayer.* .
// Прежняя деструктуризация `const { publishDiscordState } = new Proxy(...)`
// захватывала no-op заглушки в момент загрузки модуля: setStatusLayer из
// main.js подменял только statusLayer, но не уже связанные константы, —
// фазы authenticating/joining/connected молча не доходили до интерфейса.
let statusLayer = {
  publishDiscordState: () => {},
  resetDiscordState: () => {},
  getDiscordState: () => ({})
};
function setStatusLayer(layer) { statusLayer = layer || statusLayer; }
function setShutdownGuard(guard) { shutdownGuard = guard; }

/**
 * Подключает бота к голосовому каналу. Возвращает тот же результат, что
 * раньше отдавал IPC-обработчик: ок/kоd/code/message и признак saved.
 */
async function connectDiscord(details = {}) {
  const discoveryCleanup = abortDiscordDiscovery();
    const generation = cancelDiscordConnect();
    const controller = new AbortController();
    setDiscordConnectController(controller);
    const { signal } = controller;
    let saved = false;
    resetVoiceSessionFlags();

    // The network timeout is re-armed per phase. It is cleared before the SQLite
    // commit so a slow disk can never abort an already verified connection.
    let deadlineTimer = null;
    const clearDeadline = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      deadlineTimer = null;
    };
    const armDeadline = (delay, code, message) => {
      clearDeadline();
      deadlineTimer = setTimeout(() => controller.abort(discordConnectError(code, message)), delay);
    };

    return queueDiscordOperation(async () => {
      const checkCurrent = () => {
        if (shutdownGuard()) throw discordConnectError('applicationClosing', 'Приложение закрывается.');
        if (signal.aborted) throw signal.reason;
        if (generation !== getDiscordGeneration()) throw discordConnectError('discordConnectCancelled', 'Подключение к Discord отменено.');
      };
      const wait = operation => waitForDiscordOperation(operation, signal).then(value => {
        checkCurrent();
        return value;
      });

      try {
        checkCurrent();
        details = details || {};
        // Users often paste the authorization header or a quoted value.
        let token = cleanDiscordToken(details.token);
        const guildId = String(details.guildId || '').trim();
        const channelId = String(details.channelId || '').trim();
        if (!guildId || !channelId) {
          throw discordConnectError('fillServerChannel', 'Заполни ID сервера и ID голосового канала.');
        }

        if (!token) {
          try {
            const savedProfile = await wait(() => loadDiscordProfile());
            if (!savedProfile.ok || !savedProfile.found || !savedProfile.token) {
              throw discordConnectError(
                'provideToken',
                savedProfile.message || 'Вставь токен бота или восстанови доступ к сохранённому токену.'
              );
            }
            token = savedProfile.token;
          } catch (error) {
            // The saved-token error already contains the reason and the next step.
            if (error.code) throw error;
            throw discordConnectError('provideToken', error.message);
          }
        }

        await wait(() => discoveryCleanup);
        await disposeDiscordSession();
        checkCurrent();
        // Сброс причины выполняется здесь, а не в преамбуле обработчика:
        // преамбула выполняется синхронно раньше, чем отклонение предыдущей
        // попытки дочитает причину (отмена бустит поколение микрозадачей).
        clearLastExternalVoiceEnd();
        statusLayer.resetDiscordState();
        statusLayer.publishDiscordState({
          phase: 'authenticating',
          code: 'discordSigningIn',
          message: 'Выполняется вход в Discord…'
        });

        const client = new Client({
          intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
          rest: { ...DISCORD_REST_OPTIONS }
        });
        setDiscordClient(client);
        attachDiscordClientMonitoring(client, generation);
        armDeadline(DISCORD_AUTH_TIMEOUT_MS, 'discordAuthTimeout', 'Истекло время входа в Discord (20 секунд).');

        try {
          await wait(() => client.login(token));
          rememberDiscordClientToken(client, token);
        } catch (error) {
          if (error?.code === 'TokenInvalid' || error?.code === 'TokenMissing' || /invalid token/i.test(String(error?.message || ''))) {
            throw discordTokenInvalidError();
          }
          throw error;
        }

        clearDeadline();
        armDeadline(DISCORD_LOOKUP_TIMEOUT_MS, 'discordLookupTimeout', 'Истекло время получения данных сервера (20 секунд).');

        let guild;
        try {
          guild = await wait(() => client.guilds.fetch(guildId));
        } catch (error) {
          if (
            error?.code === 10004 ||
            error?.code === 'GuildNotFound' ||
            /unknown guild/i.test(String(error?.message || ''))
          ) {
            throw discordConnectError('botNotInGuild', 'Бот не добавлен на этот сервер.');
          }
          // 50001 от Discord — Missing Access, а не «бота нет на сервере».
          if (error?.code === 50001 || /missing access/i.test(String(error?.message || ''))) {
            throw discordConnectError('botCannotAccessGuild', 'Нет доступа к этому серверу. Проверь права бота.');
          }
          throw error;
        }

        let channel;
        try {
          channel = await wait(() => guild.channels.fetch(channelId));
        } catch (error) {
          if (
            error?.code === 10003 ||
            error?.code === 'UnknownChannel' ||
            /unknown channel/i.test(String(error?.message || ''))
          ) {
            throw discordConnectError('guildOrChannelNotFound', 'Сервер или канал не найден.');
          }
          if (error?.code === 50001 || /missing access/i.test(String(error?.message || ''))) {
            throw discordConnectError('missingViewPermission', 'Нет права просматривать этот канал.');
          }
          throw error;
        }
        if (!channel) {
          throw discordConnectError('guildOrChannelNotFound', 'Сервер или канал не найден.');
        }
        if (channel.type === ChannelType.GuildStageVoice) {
          throw discordConnectError('stageChannelUnsupported', 'Stage-каналы не поддерживаются. Выбери обычный голосовой канал.');
        }
        if (channel.type !== ChannelType.GuildVoice) {
          throw discordConnectError('voiceChannelInvalid', 'Указанный канал не является голосовым каналом сервера.');
        }

        let me = guild.members?.me || null;
        if (!me && typeof guild.members?.fetch === 'function') {
          me = await wait(() => guild.members.fetch(client.user.id));
        }
        await ensureDiscordPermissionRoles(guild, me, wait);
        const permissions = typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
        if (!permissions) {
          throw discordConnectError('discordLookupFailed', 'Не удалось проверить права бота в голосовом канале. Попробуй ещё раз.');
        }
        if (permissions) {
          if (!permissions.has(PermissionFlagsBits.ViewChannel)) {
            throw discordConnectError('missingViewPermission', 'Нет права просматривать этот канал.');
          }
          if (!permissions.has(PermissionFlagsBits.Connect)) {
            throw discordConnectError('missingConnectPermission', 'Нет права подключаться к этому каналу.');
          }
          if (!permissions.has(PermissionFlagsBits.Speak)) {
            throw discordConnectError('missingSpeakPermission', 'Нет права говорить в этом канале.');
          }
        }
        if (channel.full === true && !permissions.has(PermissionFlagsBits.MoveMembers)) {
          const limit = Number(channel.userLimit) || 0;
          const members = Number(channel.members?.size) || limit;
          throw discordConnectError(
            'voiceChannelFull',
            limit
              ? `Голосовой канал заполнен (${members}/${limit}).`
              : 'Голосовой канал заполнен.'
          );
        }

        clearDeadline();
        statusLayer.publishDiscordState({
          phase: 'joining',
          code: 'voiceConnecting',
          args: { channel: channel.name },
          message: 'Подключение к голосовому каналу…',
          guild: { id: guild.id, name: guild.name || guild.id },
          channel: { id: channel.id, name: channel.name || channel.id }
        });

        const connection = await joinVoiceSession({
          guild,
          channel,
          wait,
          signal,
          armJoinDeadline: () => armDeadline(DISCORD_VOICE_JOIN_TIMEOUT_MS, 'discordVoiceTimeout', 'Истекло время подключения к голосовому каналу (20 секунд).')
        });
        clearDeadline();
        checkCurrent();
        if (getLastExternalVoiceEnd()) {
          throw discordConnectError(getLastExternalVoiceEnd().code, getLastExternalVoiceEnd().message, getLastExternalVoiceEnd().args);
        }
        if (
          getDiscordClient() !== client ||
          getVoiceConnection() !== connection ||
          connection.state.status !== VoiceConnectionStatus.Ready
        ) {
          throw discordConnectError('voiceConnectionClosed', 'Голосовое соединение закрыто. Подключи бота заново.');
        }

        // Legacy callers without a mode retain manual saving after Voice Ready.
        // Automatic connections must leave every saved profile field untouched.
        const manualConnection = details.connectionMode === 'manual' || details.connectionMode == null;
        let saveError = null;
        if (manualConnection) {
          try {
            // Сохраняем только токен и тег бота. Сервер и канал в базу не
            // пишем: прямой ввод ID — аварийный путь, а сохранённые ID
            // подставлялись бы в поля настроек следующим запуском. Пустые
            // строки затирают ранее сохранённые значения.
            await saveDiscordProfile({
              token,
              botTag: client.user?.tag || client.user?.username || ''
            });
            saved = true;
          } catch (error) {
            saveError = error;
            console.warn('Discord connected, but the profile could not be saved:', error);
          }
        }
        checkCurrent();
        if (getLastExternalVoiceEnd()) {
          throw discordConnectError(getLastExternalVoiceEnd().code, getLastExternalVoiceEnd().message, getLastExternalVoiceEnd().args);
        }

        // Realtime PCM is converted to Opus only after the voice transport is Ready.
        createOpusPipeline();
        const channelName = channel.name || channel.id;
        statusLayer.publishDiscordState({
          phase: 'connected',
          guild: { id: guild.id, name: guild.name || guild.id },
          channel: { id: channel.id, name: channelName },
          audio: 'ok',
          attempt: 0
        });
        if (!manualConnection) {
          const message = `Подключено к ${channelName}.`;
          statusLayer.publishDiscordState({
            phase: 'connected',
            code: 'connectedToChannel',
            args: { channel: channelName },
            message,
            audio: 'ok'
          });
          return { ok: true, saved: false, code: 'connectedToChannel', args: { channel: channelName }, message };
        }
        if (saved) {
          const message = `Подключено к ${channelName}. Данные сохранены на этом компьютере.`;
          statusLayer.publishDiscordState({
            phase: 'connected',
            code: 'connectedAndSaved',
            args: { channel: channelName },
            message,
            audio: 'ok'
          });
          return { ok: true, saved: true, code: 'connectedAndSaved', args: { channel: channelName }, message };
        }

        const message = `Подключено к ${channelName}, но параметры не сохранены: ${saveError.message}`;
        statusLayer.publishDiscordState({
          phase: 'connected',
          code: 'connectedButNotSaved',
          args: { channel: channelName, error: saveError.message },
          message,
          audio: 'ok'
        });
        return {
          ok: true,
          saved: false,
          code: 'connectedButNotSaved',
          args: { channel: channelName, error: saveError.message },
          message
        };
      } catch (error) {
        clearDeadline();
        const external = getLastExternalVoiceEnd();
        const cancelled = generation !== getDiscordGeneration() || error?.code === 'discordConnectCancelled';
        await disposeDiscordSession();

        if (external && generation === getDiscordGeneration()) {
          // Обработчик события уже опубликовал эту же ошибку: повторная отправка
          // даёт дубликат discord:status.
          if (statusLayer.getDiscordState().code !== external.code) {
            statusLayer.publishDiscordState({
              phase: 'error',
              code: external.code,
              args: external.args || {},
              message: external.message,
              audio: 'failed'
            });
          }
          return {
            ok: false,
            cancelled: false,
            saved,
            code: external.code,
            args: external.args || {},
            message: external.message
          };
        }

        if (cancelled) {
          return {
            ok: false,
            cancelled: true,
            saved,
            code: 'discordConnectCancelled',
            message: 'Подключение к Discord отменено.'
          };
        }

        const code = saved ? 'savedButAudioFailed' : (error.code || 'discordConnectFailedDetail');
        const message = saved
          ? `Параметры сохранены, но аудио не запустилось: ${error.message || error}`
          : (error.message || 'Не удалось подключиться к Discord.');
        if (generation === getDiscordGeneration()) {
          statusLayer.publishDiscordState({
            phase: 'error',
            code,
            args: saved ? { error: error.message || String(error) } : (error.args || { error: message }),
            message,
            audio: 'failed'
          });
        }
        return {
          ok: false,
          cancelled: false,
          saved,
          code,
          args: saved ? { error: error.message || String(error) } : (error.args || { error: message }),
          message
        };
      } finally {
        clearDeadline();
        if (getDiscordConnectController() === controller) setDiscordConnectController(null);
      }
    });
}

module.exports = {
  connectDiscord,
  setStatusLayer,
  setShutdownGuard
};
