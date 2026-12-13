// Окно и его guard уехали в domains/app-window.js: main-процессу остаётся
// app, диалоги, IPC и протокол захвата.
const {
  app,
  ipcMain,
  dialog,
  protocol
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
// discord.js и @discordjs/voice здесь больше не нужны: клиент, голос и
// конвейер подключения живут в доменах discord-client/discord-voice/
// discord-connect. Главному процессу остались композиция и IPC.

// Фоновая ошибка не должна показывать диалог «ошибка главного процесса»:
// обрыв TLS-сокета (ECONNRESET) на соединении уже закрытой сессии или
// отказ таймера не убивают приложение, а уходят в лог.
process.on('uncaughtException', error => {
  console.error('Uncaught exception in the main process:', error && error.stack ? error.stack : error);
});
process.on('unhandledRejection', reason => {
  console.error('Unhandled rejection in the main process:', reason && reason.stack ? reason.stack : reason);
});

// Очередь мутаций базы живёт в домене настроек: эта обёртка отдаёт её текущее
// значение, чтобы завершение дождалось незавершённого коммита.
const settingsMutationPromise = () => settingsDomain.getSettingsMutationQueue();

// Домен настроек и хранилища: база, профиль, язык и треки библиотеки.
const settingsDomain = require('./domains/settings.js');
settingsDomain.setShutdownGuard(() => shutdownStarted);
const {
  initializeSettingsDatabase,
  adoptLegacySafeStorageKey,
  selectDiscordProfile,
  loadDiscordProfile,
  loadPlaylists,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  removePlaylistTrack,
  reorderPlaylistTracks,
  loadUiLanguage,
  saveUiLanguage,
  loadMusicVolume,
  saveMusicVolume,
  loadBrowserVolume,
  saveBrowserVolume,
  loadTheme,
  saveTheme
} = settingsDomain;

const audioDomain = require('./domains/audio-capture.js');
const {
  setPlayerHooks,
  createCaptureManager,
  ensureCaptureManager,
  startBrowserAudioCapture,
  stopBrowserAudioCapture,
  setBrowserAudioVolume,
  handleLocalAudioPlaying,
  resetLocalAudioState: resetAudioState,
  isRegisteredAudioSource
} = audioDomain;
// Guard завершения: аудио-домен спрашивает его перед стартом захвата,
// привязками вкладок и таймерами простоя — при закрытии приложения ничего
// не должно запускаться или переподключаться.
audioDomain.setShutdownGuard(() => shutdownStarted);

// Домен окна: BrowserWindow, guard вебви и статусный слой Discord.
const appWindowDomain = require('./domains/app-window.js');
const {
  createWindow,
  resetDiscordState,
  publishDiscordState,
  getDiscordState,
  getWindow,
  isTrustedWindowSender
} = appWindowDomain;

// Домен медиа-импорта: FFmpeg и файлы библиотеки.
const mediaImportDomain = require('./domains/media-import.js');
const {
  AUDIO_IMPORT_EXTENSIONS,
  importAndPersistMediaPaths,
  stopActiveFfmpegProcesses
} = mediaImportDomain;
mediaImportDomain.setShutdownGuard(() => shutdownStarted);

// Домен Discord-голоса: PCM-сток, плеерные хуки и разбор сессии.
const voiceDomain = require('./domains/discord-voice.js');
const {
  setStatusHooks: setVoiceStatusHooks,
  setIdleHooks: setVoiceIdleHooks,
  onPcmFrame,
  disconnectDiscord,
  pausePlayer,
  resumePlayer,
  warmUpOpusEncoder
} = voiceDomain;
// Статусы публикует домен окна; хук простоя — из аудио-домена.
setVoiceStatusHooks({ publishDiscordState, resetDiscordState });
audioDomain.setCaptureStatusHook(({ status, error }) => {
  publishDiscordState({ audioCapture: status, audioError: error || '' });
});
setVoiceIdleHooks({ getIdleState: () => audioDomain.getIdleState() });

// Домен Discord-клиента: загрузка списка серверов для панели настроек и
// очередь операций, в которую эта загрузка встаёт.
const discordClientDomain = require('./domains/discord-client.js');
const {
  discoverDiscordGuilds,
  discoverDiscordChannels,
  queueDiscordOperation
} = discordClientDomain;

// Домен подключения к Discord: токен → сервер → права → голос → профиль.
// Guard источника и проверка завершения остаются в IPC-слое main.js.
const discordConnectDomain = require('./domains/discord-connect.js');
const { connectDiscord } = discordConnectDomain;
// Статусы публикует домен окна; признак завершения живёт здесь.
discordConnectDomain.setStatusLayer({ publishDiscordState, resetDiscordState, getDiscordState });
discordConnectDomain.setShutdownGuard(() => shutdownStarted);

// Домен загрузки видео: yt-dlp скачивает в папку Загрузок, прогресс уходит
// в окно. Окно передаётся так же, как медиа-домену.
const mediaDownloadDomain = require('./domains/media-download.js');
const { downloadVideo, stopActiveYtDlpProcesses, cancelActiveYtDlpDownloads } = mediaDownloadDomain;

// Домен обновлений внешних компонентов: yt-dlp и FFmpeg живут в профиле
// пользователя, а встроенные копии остаются резервом при недоступной сети.
const componentUpdatesDomain = require('./domains/component-updates.js');
componentUpdatesDomain.setShutdownGuard(() => shutdownStarted);

let shutdownStarted = false;
let shutdownComplete = false;
// The capture renderer uses a dedicated secure origin so Chromium permission
// checks can identify it even when Electron supplies a null WebContents.
// URL страницы захвата живёт в аудио-домене: главному процессу остаются
// схема и хост для проверки разрешений.
const { CAPTURE_SCHEME, CAPTURE_HOST } = require('./constants.js');
protocol.registerSchemesAsPrivileged([{
  scheme: CAPTURE_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
}]);

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  try {
    // Serve the hidden capture page from a unique secure origin. Electron's
    // permission-check callback may provide a null WebContents; the dedicated
    // origin lets us safely identify the capture renderer in that case.
    protocol.handle(CAPTURE_SCHEME, request => {
      let requestedUrl;
      try { requestedUrl = new URL(request.url); } catch {
        return new Response('Bad request', { status: 400 });
      }
      if (requestedUrl.hostname !== CAPTURE_HOST) {
        return new Response('Not found', { status: 404 });
      }

      // The hidden page loads its AudioWorklet as a relative module URL. Both
      // resources must be served by this custom protocol; serving only the HTML
      // makes audioWorklet.addModule() fail during application initialization.
      const captureAssets = {
        '/capture.html': {
          file: 'capture.html',
          contentType: 'text/html; charset=utf-8'
        },
        '/pcm-stream.worklet.js': {
          file: 'pcm-stream.worklet.js',
          contentType: 'text/javascript; charset=utf-8'
        }
      };
      const asset = captureAssets[requestedUrl.pathname];
      if (!asset || !['GET', 'HEAD'].includes(request.method)) {
        return new Response('Not found', { status: 404 });
      }

      try {
        const body = fs.readFileSync(path.join(__dirname, 'audio', asset.file));
        return new Response(request.method === 'HEAD' ? null : body, {
          status: 200,
          headers: {
            'Content-Type': asset.contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Resource-Policy': 'same-origin',
            ...(asset.file === 'capture.html'
              ? { 'Permissions-Policy': 'display-capture=(self)' }
              : {})
          }
        });
      } catch (error) {
        console.error(`Unable to serve the audio capture asset ${asset.file}:`, error);
        return new Response('Capture asset unavailable', { status: 500 });
      }
    });

    const isTrustedCaptureRenderer = contents => {
      if (!contents || contents.isDestroyed()) return false;
      if (audioDomain.getCaptureManager()?.captureWindow?.webContents === contents) return true;
      try {
        const currentUrl = new URL(contents.getURL());
        return currentUrl.protocol === `${CAPTURE_SCHEME}:` &&
          currentUrl.hostname === CAPTURE_HOST &&
          currentUrl.pathname === '/capture.html';
      } catch {
        return false;
      }
    };

    // Electron 45 reports chromeMediaSource:'tab' permission requests against
    // the WebContents being captured (index.html / the active webview), not
    // against the hidden capture renderer. Authorize only WebContents that the
    // AudioCaptureManager has explicitly registered as current audio sources.
    const isAudioOnlyCaptureRequest = details => {
      const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
      const mediaType = details?.mediaType;
      // Reject any request that asks for video. On older Chromium builds the
      // media type may be omitted; that fallback remains constrained to the
      // exact, currently registered source WebContents below.
      if (mediaTypes.includes('video') || mediaType === 'video') return false;
      if (mediaTypes.length && !mediaTypes.includes('audio')) return false;
      if (mediaType && !['audio', 'unknown'].includes(mediaType)) return false;
      return true;
    };

    const mayCaptureAudio = (contents, permission, details = {}) => {
      if (permission !== 'display-capture' || !isAudioOnlyCaptureRequest(details)) return false;
      return isTrustedCaptureRenderer(contents) || isRegisteredAudioSource(contents);
    };

    // Only the hidden capture renderer and the exact source WebContents it is
    // currently capturing may use tab-audio capture. Remote pages cannot
    // request camera/microphone or capture arbitrary windows/screens.
    const { session } = require('electron');
    // Шумные записи о каждом выданном разрешении не нужны: в лог идёт только
    // отказ — это и есть сигнал об атаке или неверной конфигурации. Выдачи молчат.
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details = {}) => {
      const allowed = mayCaptureAudio(contents, permission, details);
      if (!allowed && (permission === 'display-capture' || permission === 'media')) {
        let url = details.requestingUrl || 'unknown';
        try { url = contents?.getURL?.() || url; } catch {}
        const mediaTypes = Array.isArray(details.mediaTypes) ? details.mediaTypes.join(',') : 'unspecified';
        console.warn(
          `[permissions] denied request ${permission} from ${url}; ` +
          `webContents=${contents?.id ?? 'null'}; type=${contents?.getType?.() ?? 'unknown'}; mediaTypes=${mediaTypes}; ` +
          `registeredAudioSource=${isRegisteredAudioSource(contents)}`
        );
      }
      callback(allowed);
    });
    session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details = {}) => {
      const allowed = mayCaptureAudio(contents, permission, details);
      if (!allowed && (permission === 'display-capture' || permission === 'media')) {
        console.warn(
          `[permissions] denied check ${permission} from ${requestingOrigin || 'unknown'}; ` +
          `webContents=${contents?.id ?? 'null'}; mediaType=${details.mediaType || 'unspecified'}; ` +
          `registeredAudioSource=${isRegisteredAudioSource(contents)}`
        );
      }
      return allowed;
    });

    adoptLegacySafeStorageKey();
    await initializeSettingsDatabase();
    // Инъекции аудио-домена: пауза плеера — в аудиоплеер @discordjs/voice,
    // PCM-кадры менеджер захвата получает единственным путём — аргументом
    // createCaptureManager (бывший setPcmSink был мёртвой инъекцией).
    setPlayerHooks({ suspend: pausePlayer, resume: resumePlayer });
    const captureManager = createCaptureManager(onPcmFrame);
    // Прогрев нативного Opus-энкодера: разовая инициализация модуля не должна
    // ложиться на момент подключения бота к голосовому каналу.
    warmUpOpusEncoder();
    // Интерфейс должен открываться, даже если звуковой движок не поднялся:
    // без этого сбой AudioWorklet закрывал всё приложение.
    await captureManager.waitUntilReady().catch(error => {
      console.error('Audio capture is not ready; continuing without it:', error);
    });
    createWindow();
    // Прогресс загрузки видео уходит в окно: домен получает его ссылку.
    mediaDownloadDomain.setMainWindow(getWindow());
    // Обновления компонентов не блокируют запуск: сеть проверяется по таймеру.
    componentUpdatesDomain.setMainWindow(getWindow());
    componentUpdatesDomain.initialize();
  } catch (error) {
    dialog.showErrorBox(
      'Hjvfy Discord Audio Bot — ошибка запуска',
      `Не удалось инициализировать приложение.\n\n${error.message}\n\nСуществующие файлы базы настроек не были удалены.`
    );
    app.quit();
  }
});

// На darwin закрытие окна не завершает приложение: при следующем activate
// domains/app-window.js создаёт окно заново, а менеджер захвата поднимается
// вместе с ним — resetAudioState при закрытии окна уничтожил прежний, и без
// этого пересоздания любой захват падал бы с «Захват звука ещё не готов».
app.on('activate', () => {
  if (process.platform !== 'darwin' || !hasSingleInstanceLock) return;
  ensureCaptureManager(onPcmFrame).waitUntilReady().catch(error => {
    console.error('Audio capture is not ready; continuing without it:', error);
  });
});

app.on('before-quit', event => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;
  const ffmpegCleanup = stopActiveFfmpegProcesses();
  const componentUpdatesCleanup = componentUpdatesDomain.abortActiveOperations();
  // Активная загрузка yt-dlp останавливается вместе с приложением: процесс
  // гасится деревом, недокачанный файл из Загрузок удаляется.
  const ytdlpCleanup = stopActiveYtDlpProcesses();
  resetAudioState();

  let shutdownTimer = null;
  const discordCleanup = Promise.race([
    disconnectDiscord(),
    new Promise(resolve => { shutdownTimer = setTimeout(resolve, 3_000); })
  ]).finally(() => clearTimeout(shutdownTimer));
  // The network deadline must never interrupt a database commit.
  Promise.allSettled([settingsMutationPromise(), ffmpegCleanup, discordCleanup, componentUpdatesCleanup, ytdlpCleanup]).finally(() => {
    shutdownComplete = true;
    app.quit();
  });
});

ipcMain.on('local-audio:playing', (event, playing) => {
  if (!isTrustedWindowSender(event)) return;
  handleLocalAudioPlaying(playing);
});

// Импорт файлов в библиотеку плейлиста: каждый плейлист — самостоятельная
// библиотека, поэтому цель импорта указывает renderer.
ipcMain.handle('playlists:import', async (event, playlistId) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса импорта файлов.');
  }
  if (shutdownStarted) return { files: [], errors: ['Приложение закрывается.'] };
  const result = await dialog.showOpenDialog(getWindow(), {
    title: 'Добавить аудио и видеофайлы',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Медиафайлы с аудио', extensions: AUDIO_IMPORT_EXTENSIONS }]
  });
  if (result.canceled) return { files: [], errors: [] };
  return importAndPersistMediaPaths(result.filePaths, playlistId);
});

ipcMain.handle('playlists:import-dropped', async (event, playlistId, filePaths) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса импорта файлов.');
  }
  if (shutdownStarted) return { files: [], errors: ['Приложение закрывается.'] };
  if (!Array.isArray(filePaths)) {
    return { files: [], errors: ['Не удалось прочитать перетаскиваемые файлы.'] };
  }
  return importAndPersistMediaPaths(filePaths, playlistId);
});

// аудиофайлы остаются в библиотеке — плейлист только ссылается на них.
ipcMain.handle('playlists:load', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса плейлистов.');
  }
  return { ok: true, playlists: await loadPlaylists() };
});

ipcMain.handle('playlists:create', async (event, name) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса создания плейлиста.');
  }
  return createPlaylist(name);
});

ipcMain.handle('playlists:rename', async (event, playlistId, name) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса переименования плейлиста.');
  }
  return renamePlaylist(playlistId, name);
});

ipcMain.handle('playlists:delete', async (event, playlistId) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса удаления плейлиста.');
  }
  return deletePlaylist(playlistId);
});


ipcMain.handle('playlists:remove-track', async (event, playlistId, trackId) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса удаления трека.');
  }
  return removePlaylistTrack(playlistId, trackId);
});

ipcMain.handle('playlists:reorder', async (event, playlistId, orderedIds) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса изменения порядка треков.');
  }
  return reorderPlaylistTracks(playlistId, orderedIds);
});

ipcMain.handle('audio-capture:start-browser', async (event, webContentsId, gain) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса захвата браузера.');
  }
  if (shutdownStarted) {
    return { ok: false, retrying: false, code: 'applicationClosing', message: 'Приложение закрывается.' };
  }
  try {
    await startBrowserAudioCapture(webContentsId, gain);
    return { ok: true, message: 'Постоянная передача звука браузера подключена.' };
  } catch (error) {
    // Повтор назначает только домен, и только когда у вкладки уже есть
    // привязка: retrying обещаем ровно тогда, когда восстановление
    // действительно запланировано. Иначе renderer ждал бы его напрасно.
    console.warn('Initial browser audio capture failed:', error.message || error);
    const retrying = audioDomain.scheduleBrowserAudioReconnectByContents(webContentsId, 'initial-capture-failed');
    if (retrying) {
      return { ok: false, retrying: true, message: 'Захват браузера восстанавливается автоматически.' };
    }
    return { ok: false, retrying: false, message: error.message || String(error) };
  }
});

// Вызывается при закрытии вкладки. Останавливает только источники, ранее
// зарегистрированные как браузерные; локальный плеер этим вызовом не затрагивается.
ipcMain.handle('audio-capture:stop-browser', async (event, webContentsId) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса остановки захвата браузера.');
  }
  return stopBrowserAudioCapture(webContentsId);
});

ipcMain.handle('audio-capture:set-browser-volume', async (event, value) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса громкости.');
  }
  return setBrowserAudioVolume(value);
});

// Версия приложения — из package.json через Electron: сайдбар показывает её
// как есть, без каких-либо вычислений от источника. Смену версии делает
// владелец проекта явно, под релиз.
ipcMain.handle('app:info', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса информации о приложении.');
  }
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform
  };
});

ipcMain.handle('app-language:load', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса языка интерфейса.');
  }
  return { language: loadUiLanguage() };
});

ipcMain.handle('app-language:save', async (event, language) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник сохранения языка интерфейса.');
  }
  return { language: await saveUiLanguage(language) };
});

ipcMain.handle('audio-volume:load', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса громкости.');
  }
  return {
    musicVolume: loadMusicVolume(),
    browserVolume: loadBrowserVolume()
  };
});

ipcMain.handle('audio-volume:save-music', async (event, volume) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник сохранения громкости.');
  }
  return { musicVolume: await saveMusicVolume(volume) };
});

ipcMain.handle('audio-volume:save-browser', async (event, volume) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник сохранения громкости.');
  }
  return { browserVolume: await saveBrowserVolume(volume) };
});

ipcMain.handle('discord:settings:load', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса настроек Discord.');
  }
  try {
    const profile = await loadDiscordProfile();
    // Never send the decrypted bot token to the renderer. It stays in the main
    // process and is used there when the token field is left empty.
    return {
      ok: profile.ok,
      found: profile.found,
      hasToken: Boolean(profile.token),
      guildId: profile.guildId || '',
      channelId: profile.channelId || '',
      guildName: profile.guildName || '',
      channelName: profile.channelName || '',
      botTag: profile.botTag || '',
      message: profile.message
    };
  } catch (error) {
    const profile = selectDiscordProfile();
    return {
      ok: false,
      code: error.code || '',
      found: Boolean(profile),
      guildId: profile?.guildId || '',
      channelId: profile?.channelId || '',
      guildName: profile?.guildName || '',
      channelName: profile?.channelName || '',
      botTag: profile?.botTag || '',
      message: error.message
    };
  }
});

ipcMain.handle('discord:discover', async (event, details = {}) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса списка серверов Discord.');
  }
  if (shutdownStarted) {
    return { ok: false, code: 'applicationClosing', message: 'Приложение закрывается.' };
  }
  return queueDiscordOperation(async () => {
    try {
      return await discoverDiscordGuilds(details);
    } catch (error) {
      return {
        ok: false,
        code: error.code || 'discordDiscoveryFailed',
        message: error.message || String(error)
      };
    }
  });
});

ipcMain.handle('discord:discover-channels', async (event, details = {}) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса списка каналов Discord.');
  }
  if (shutdownStarted) {
    return { ok: false, code: 'applicationClosing', message: 'Приложение закрывается.' };
  }
  return queueDiscordOperation(async () => {
    try {
      return await discoverDiscordChannels(details);
    } catch (error) {
      return {
        ok: false,
        code: error.code || 'discordDiscoveryFailed',
        message: error.message || String(error)
      };
    }
  });
});

ipcMain.handle('ytdlp:download', async (event, url) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса загрузки видео.');
  }
  if (shutdownStarted) {
    return { ok: false, code: 'applicationClosing', message: 'Приложение закрывается.' };
  }
  try {
    return await downloadVideo(url);
  } catch (error) {
    // Отмена пользователем — ожидаемый исход, а не сбой: renderer различает
    // его по коду и показывает «Отменено» вместо «Ошибка».
    if (error && error.code === 'downloadCancelled') {
      return { ok: false, code: 'downloadCancelled', message: error.message };
    }
    throw error;
  }
});

ipcMain.handle('ytdlp:cancel', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса отмены загрузки видео.');
  }
  const result = await cancelActiveYtDlpDownloads();
  // Диагностика в терминале: видно, доходит ли запрос отмены и сколько
  // загрузок main успел погасить.
  console.log('[hdab] ytdlp:cancel →', result);
  return result;
});

ipcMain.handle('updates:state', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса состояния обновлений.');
  }
  return componentUpdatesDomain.getState();
});

ipcMain.handle('updates:check', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса проверки обновлений.');
  }
  return componentUpdatesDomain.checkAll();
});

ipcMain.handle('theme:load', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса темы.');
  }
  return loadTheme();
});

ipcMain.handle('theme:save', async (event, theme) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник сохранения темы.');
  }
  return saveTheme(theme);
});

ipcMain.handle('discord:connect', async (event, details = {}) => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса подключения Discord.');
  }
  if (shutdownStarted) {
    return { ok: false, cancelled: false, saved: false, code: 'applicationClosing', message: 'Приложение закрывается.' };
  }
  const result = await connectDiscord(details);
  return result;
});

ipcMain.handle('discord:disconnect', async event => {
  if (!isTrustedWindowSender(event)) {
    throw new Error('Недопустимый источник запроса отключения Discord.');
  }
  await disconnectDiscord();
  return { ok: true };
});
