// Проверка контрактов между preload, main, renderer, разметкой и i18n.
// Ловит «мёртвые мосты»: канал IPC без обработчика, API renderer'а без
// реализации в preload, ссылку на отсутствующий DOM-id и ключ/код ошибки
// без перевода в одном из языков.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const srcPreload = read('src/preload.js');
const srcMain = read('src/main.js');
const srcRenderer = read('src/renderer.js') + '\n' + read('src/renderer-browser.js');
const srcRendererDiscord = read('src/renderer-discord.js');
// renderer разбит на чистые помощники и диалоги; DOM-id и ключи перевода
// проверяются по всем трём файлам, иначе вынесенная секция выпадает из теста.
const srcRendererDialogs = read('src/renderer-dialogs.js');
const srcRendererPlayer = read('src/renderer-player.js');
const srcRendererLibrary = read('src/renderer-library.js');
const srcRendererUi = srcRenderer + '\n' + srcRendererDialogs + '\n' + srcRendererPlayer + '\n' + srcRendererLibrary + '\n' + srcRendererDiscord;
const srcHtml = read('src/index.html');
const srcI18n = read('src/i18n.js');
const srcCss = read('src/style.css');
const srcCapturePreload = read('src/audio/capture-preload.js');

// Main-процесс разбит на домены: каналы и коды ошибок ищем во всех исходниках.
const domainsDirectory = path.join(root, 'src', 'domains');
const domainSources = {};
for (const entry of fs.readdirSync(domainsDirectory)) {
  if (entry.endsWith('.js')) domainSources[entry] = read(`src/domains/${entry}`);
}
const allMainSources = srcMain + '\n' + Object.values(domainSources).join('\n');

const failures = [];
function check(name, ok, detail = '') {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
  else process.stdout.write(`ok   ${name}${detail ? ` (${detail})` : ''}\n`);
}

/* ---------- 1. IPC-каналы ---------- */

// preload исполняется в vm с заглушкой electron: собираем exposed API и каналы.
const exposed = {};
const preloadChannels = { invoke: new Set(), send: new Set(), on: new Set() };
const preloadSandbox = {
  require(name) {
    if (name !== 'electron') throw new Error(`unexpected require: ${name}`);
    return {
      contextBridge: {
        exposeInMainWorld(name, api) {
          if (name !== 'hdab') throw new Error(`unexpected bridge: ${name}`);
          Object.assign(exposed, api);
        }
      },
      ipcRenderer: {
        invoke: (channel) => { preloadChannels.invoke.add(channel); return Promise.resolve({}); },
        send: (channel) => { preloadChannels.send.add(channel); },
        on: (channel) => { preloadChannels.on.add(channel); }
      },
      webUtils: { getPathForFile: () => '' }
    };
  }
};
vm.runInContext(srcPreload, vm.createContext(preloadSandbox));
// Подписки регистрируются лениво — при вызове API из renderer'а, поэтому
// вызываем каждую exposed-функцию, чтобы собрать реальные каналы.
for (const name of Object.keys(exposed)) {
  try {
    const result = exposed[name](() => {});
    if (result && typeof result.then === 'function') result.catch(() => {});
  } catch {}
}

const handled = new Set([...srcMain.matchAll(/ipcMain\.(?:handle|on)\('([^']+)'/g)].map((m) => m[1]));
// Каналы могут исходить из домена, поэтому эмиттеры ищем во всех исходниках main.
// Домен пишет их через обёртку mainContents(), поэтому покрываем оба вида.
const emitted = new Set([
  ...allMainSources.matchAll(/(?:webContents|mainContents\(\))\.send\('([^']+)'/g).map((m) => m[1])
]);
const captureEmitted = new Set([...srcCapturePreload.matchAll(/ipcRenderer\.send\('([^']+)'/g)].map((m) => m[1]));
const captureHandled = new Set([...srcCapturePreload.matchAll(/ipcRenderer\.on\('([^']+)'/g)].map((m) => m[1]));
const mainCaptureHandled = new Set([...srcMain.matchAll(/ipcMain\.on\('([^']+)'/g)].map((m) => m[1]));

check(
  'preload invoke has a main handler',
  [...preloadChannels.invoke].every((channel) => handled.has(channel)),
  [...preloadChannels.invoke].filter((c) => !handled.has(c)).join(', ') || `${preloadChannels.invoke.size} channels`
);
check(
  'preload send has a main listener',
  [...preloadChannels.send].every((channel) => handled.has(channel) || mainCaptureHandled.has(channel)),
  [...preloadChannels.send].filter((c) => !handled.has(c) && !mainCaptureHandled.has(c)).join(', ') || `${preloadChannels.send.size} channels`
);
check(
  'preload subscription has an emitter',
  [...preloadChannels.on].every((channel) => emitted.has(channel) || captureEmitted.has(channel) || handled.has(channel)),
  [...preloadChannels.on].filter((c) => !emitted.has(c) && !captureEmitted.has(c) && !handled.has(c)).join(', ') || `${preloadChannels.on.size} channels`
);
check(
  'main emits only channels someone listens to',
  [...emitted].every((channel) => preloadChannels.on.has(channel) || captureHandled.has(channel)),
  [...emitted].filter((c) => !preloadChannels.on.has(c) && !captureHandled.has(c)).join(', ') || `${emitted.size} channels`
);
check(
  'capture channels are wired on both sides',
  [...captureHandled].every((channel) => emitted.has(channel) || mainCaptureHandled.has(channel) || preloadChannels.send.has(channel)),
  `${captureHandled.size} channels`
);

/* ---------- 2. API моста ---------- */

const apiNames = Object.keys(exposed);
const usedApi = [...new Set([
  ...[...srcRendererUi.matchAll(/window\.hdab\.([A-Za-z0-9_]+)/g)].map((m) => m[1]),
  // Модули renderer получают мост параметром bridge: вызовы bridge.x — тот же
  // публичный API preload, что и window.hdab.x в основном файле.
  ...[...srcRendererUi.matchAll(/\bbridge\.([A-Za-z0-9_]+)/g)].map((m) => m[1])
])];
check(
  'renderer uses only exposed APIs',
  usedApi.every((name) => apiNames.includes(name)),
  usedApi.filter((n) => !apiNames.includes(n)).join(', ') || `${usedApi.length} of ${apiNames.length}`
);
const unusedApi = apiNames.filter((name) => !usedApi.includes(name));
check('no dead API in preload', unusedApi.length === 0, unusedApi.join(', ') || `${apiNames.length} exposed`);

/* ---------- 3. DOM-id ---------- */

const htmlIds = new Set([...srcHtml.matchAll(/id="([a-z0-9-]+)"/g)].map((m) => m[1]));
const referenced = [...new Set([...srcRendererUi.matchAll(/getElementById\('([a-z0-9-]+)'\)/g)].map((m) => m[1]))];
check(
  'renderer references only existing ids',
  referenced.every((id) => htmlIds.has(id)),
  referenced.filter((id) => !htmlIds.has(id)).join(', ') || `${referenced.length} ids`
);
// Скрипты renderer: порядок важен — ядро, диалоги и плеер должны существовать
// до выполнения renderer.js, иначе renderAll или создание плеера упадёт на
// старте.
const localScripts = [...srcHtml.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
const missingScripts = localScripts.filter((file) => !fs.existsSync(path.join(root, 'src', file)));
check('all renderer scripts exist', missingScripts.length === 0, missingScripts.join(', ') || localScripts.join(' → '));
const beforeRenderer = ['renderer-core.js', 'renderer-dialogs.js', 'renderer-library.js', 'renderer-player.js', 'renderer-browser.js', 'renderer-discord.js'];
check(
  'renderer helpers load before renderer',
  beforeRenderer.every((file) =>
    localScripts.indexOf(file) >= 0 &&
    localScripts.indexOf(file) < localScripts.indexOf('renderer.js')
  ),
  localScripts.join(' → ')
);
// Динамические id проверяем по шаблону: '<prefix>-panel' и 'connection-mode-<value>'.
const dynamicIds = ['local', 'browser', 'settings'].map((section) => `${section}-panel`);
check(
  'dynamic panel ids exist',
  dynamicIds.every((id) => htmlIds.has(id)),
  dynamicIds.filter((id) => !htmlIds.has(id)).join(', ') || dynamicIds.join(', ')
);
for (const mode of ['auto', 'manual']) {
  check(`connection-mode-${mode} exists`, htmlIds.has(`connection-mode-${mode}`));
}
// Классы из разметки должны иметь правило в CSS.
const htmlClasses = [...new Set([...srcHtml.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean))];
const cssClasses = new Set([...srcCss.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/g)].map((m) => m[1]));
check(
  'markup classes have CSS rules',
  htmlClasses.every((name) => cssClasses.has(name)),
  htmlClasses.filter((c) => !cssClasses.has(c)).join(', ') || `${htmlClasses.length} classes`
);
// Кнопки создания несут один и тот же обычный плюс перед подписью:
// он читается как добавление, а не как крестик закрытия.
const buttonMarkup = (id) => {
  const at = srcHtml.indexOf(`id="${id}"`);
  const open = srcHtml.lastIndexOf('<button', at);
  const close = srcHtml.indexOf('</button>', at);
  return srcHtml.slice(open, close);
};
const buttonsWithIcon = ['create-playlist', 'new-browser-tab'].filter((id) => {
  const markup = buttonMarkup(id);
  return markup.includes('<path d="M12 5v14M5 12h14"') && !markup.includes('<circle');
});
check(
  'the create buttons carry the add icon',
  buttonsWithIcon.length === 2,
  buttonsWithIcon.join(', ') || 'create-playlist, new-browser-tab'
);
// «Создать плейлист» рисуется как «Новая вкладка»: без обводки границы и без
// заливки — прозрачный фон, при hover меняется только фон.
const playlistCreateBlock = srcCss.match(/\.playlist-create\s*\{[^}]*\}/);
const playlistCreateHover = srcCss.match(/\.playlist-create:hover\s*\{[^}]*\}/);
check(
  'the create-playlist button has no border like the new-tab button',
  Boolean(playlistCreateBlock && playlistCreateHover) &&
    !/border\s*:/.test(playlistCreateBlock[0]) &&
    /background:\s*transparent/.test(playlistCreateBlock[0]) &&
    !/border\s*:/.test(playlistCreateHover[0]),
  '.playlist-create { background: transparent } without border, hover without border-color'
);
// Счётчики треков убраны из UI: ни бейджа в чипе плейлиста, ни бейджа в
// тулбаре панели — их нет ни в разметке, ни в стилях, ни в renderer.
check(
  'track-count badges are removed from markup, styles and renderer',
  !srcHtml.includes('id="track-count"') &&
    !srcCss.includes('.track-count') &&
    !srcRenderer.includes("getElementById('track-count')") &&
    !srcRenderer.includes('playlist-chip-count') &&
    !srcCss.includes('.playlist-chip-count'),
  'no track-count / playlist-chip-count anywhere'
);
// Кнопки «Удалить плейлист» в тулбаре нет: плейлист удаляется только
// крестиком справа от названия в чипе (data-remove-playlist).
check(
  'playlist deletion lives only on the chip close button',
  !srcHtml.includes('id="delete-playlist"') &&
    !srcCss.includes('#delete-playlist') &&
    !srcRendererUi.includes('delete-playlist') &&
    srcRendererUi.includes('data-remove-playlist') &&
    /\.playlist-chip-remove\s*\{/.test(srcCss),
  'no #delete-playlist anywhere; the chip X remains'
);
// Диалог паузы YouTube («Video paused. Continue watching?») закрывается
// инъекцией в webview на dom-ready: расширения в sandbox-webview не встают.
// Скрипт обязан следить за yt-confirm-dialog-renderer, кликать #confirm-button
// и самому ограничиваться доменами YouTube.
check(
  'pause-dialog auto-confirm is injected on webview dom-ready',
  srcRenderer.includes('const YOUTUBE_AUTO_CONFIRM_SCRIPT = `') &&
    srcRenderer.includes('yt-confirm-dialog-renderer') &&
    srcRenderer.includes('#confirm-button') &&
    srcRenderer.includes('video.paused') &&
    srcRenderer.includes("host !== 'youtube.com'") &&
    srcRenderer.includes('function injectYouTubeAutoConfirm(tab)') &&
    /addEventListener\('dom-ready'[\s\S]{0,500}?injectYouTubeAutoConfirm\(tab\)/.test(srcRenderer),
  'injection wired into dom-ready; script scoped to YouTube and watching the dialog'
);
// Стабильность аудиотракта: heartbeat WebSocket захвата (half-open TCP
// детектится по потере pong), watchdog свежести кадров (тишина > 10 с при
// живом сокете перезапускает окно), backoff рестарта окна с потолком 30 с,
// буферы сокета и worklet по 16 кадров (320 мс запаса против джанка), backoff
// ретрай захвата из renderer с потолком 10 с.
const srcAudioDomain = domainSources['capture-manager.js'];
const srcWorklet = read('src/audio/pcm-stream.worklet.js');
check(
  'audio capture keeps a websocket heartbeat with two-strike pong tracking',
  srcAudioDomain.includes('_heartbeatTick') &&
    srcAudioDomain.includes("socket.on('pong'") &&
    srcAudioDomain.includes('socket.ping()') &&
    srcAudioDomain.includes('socket.terminate()') &&
    srcAudioDomain.includes('missedPongs') &&
    /setInterval\(\(\) => \{\s*this\._heartbeatTick\(\);\s*this\._frameFreshnessTick\(\);/.test(srcAudioDomain) &&
    srcAudioDomain.includes('this.lastFrameAt = Date.now()') &&
    srcAudioDomain.includes('clearInterval(this.heartbeatTimer)'),
  'half-open socket is cut only after two missed pongs, and a frame stall is caught by the freshness watchdog'
);
check(
  'capture socket accepts exactly one PCM frame per message',
  /maxPayload: PCM_FRAME_BYTES,/.test(srcAudioDomain) &&
    domainSources['discord-voice.js'].includes('frame.length !== PCM_FRAME_BYTES'),
  'a composite frame never reaches the Opus encoder in parts'
);
check(
  'capture preload watches a suspended audio context while sources are live',
  srcCapturePreload.includes('CAPTURE_CONTEXT_WATCHDOG_MS = 5_000') &&
    /audioContext\.state === 'suspended' && sources\.size > 0/.test(srcCapturePreload) &&
    srcCapturePreload.includes('clearInterval(contextWatchdogTimer)'),
  'Chromium auto-suspending the hidden window must not silence Discord while the heartbeat stays alive'
);
check(
  'local playback guards against a superseded play request',
  srcRendererPlayer.includes('let playRequestToken = 0;') &&
    srcRendererPlayer.includes('++playRequestToken') &&
    srcRendererPlayer.includes('token !== playRequestToken') &&
    srcRendererPlayer.includes("error?.name === 'AbortError'"),
  'a stale play() rejection after a new src must not overwrite the newer track UI'
);
check(
  'update downloads guard the response stream and close the socket on write failure',
  domainSources['updates-network.js'].includes("response.once('error'") &&
    domainSources['updates-network.js'].includes('result.response.destroy()'),
  'a socket reset on a discarded response must not raise uncaughtException; a failed write must not leave the socket hanging'
);
check(
  'discord REST clients keep retries enabled for stale-socket ECONNRESET after a network restart',
  domainSources['discord-connect.js'].includes('rest: { ...DISCORD_REST_OPTIONS }') &&
    domainSources['discord-client.js'].includes('rest: { ...DISCORD_REST_OPTIONS }') &&
    !/retries:\s*0\s*[,}\]]/.test(allMainSources),
  '@discordjs/rest retries ECONNRESET only while retries > 0; with 0 discovery and connect failed right after the internet came back'
);
check(
  'library reads are batched async stat passes and the opus encoder is warmed up at startup',
  /async function readLibraryTracks\(/.test(domainSources['settings-library.js']) &&
    /async function loadPlaylists\(/.test(domainSources['settings-library.js']) &&
    /async function existingPaths\(/.test(domainSources['settings-library.js']) &&
    srcMain.includes('await loadPlaylists()') &&
    srcMain.includes('warmUpOpusEncoder()') &&
    /function warmUpOpusEncoder\(\)/.test(domainSources['discord-voice.js']),
  'per-track fs.existsSync blocked the main loop on every library load; the one-time native encoder init must not land on the connect path'
);
check(
  'capture socket and worklet buffers hold sixteen frames of headroom',
  /MAX_SOCKET_BUFFER_BYTES = OPUS_FRAME_SAMPLES \* CHANNELS \* 2 \* 16/.test(srcCapturePreload) &&
    /pendingFrames < 16/.test(srcWorklet),
  '320 ms of jank tolerance on both queue bounds'
);
check(
  'capture window restart backoff is capped at 30 s',
  srcAudioDomain.includes('CAPTURE_RESTART_MAX_MS = 30_000') &&
    /Math\.min\(CAPTURE_RESTART_MAX_MS, 350 \* \(2 \*\* exponent\)\)/.test(srcAudioDomain),
  'persistent capture-window failures back off instead of retrying every 5 s'
);
check(
  'renderer capture retry backs off to a 10 s ceiling',
  srcRenderer.includes('BROWSER_CAPTURE_RETRY_MAX_MS = 10_000') &&
    /Math\.min\(BROWSER_CAPTURE_RETRY_MAX_MS, BROWSER_CAPTURE_RETRY_BASE_MS \* \(2 \*\* exponent\)\)/.test(srcRenderer) &&
    srcRenderer.includes('tab.captureRetryAttempts = 0'),
  'retry delay grows 1.5 s -> 10 s and resets on success'
);
// Крестик в чипе центрируется гридом. Системный padding кнопки (1px 6px)
// сужал контентную область, и иконка уезжала на 2px вправо от центра.
check(
  'the playlist close button resets the UA padding',
  /\.playlist-chip-remove\s*\{[^}]*padding:\s*0\s*;/.test(srcCss),
  '.playlist-chip-remove { padding: 0 }'
);
// Крестик чипа должен быть того же размера, что у вкладки: 12px.
check(
  'the playlist close icon matches the tab size',
  /\.playlist-chip-remove svg\s*\{[^}]*width:\s*12px;[^}]*height:\s*12px;/.test(srcCss),
  '.playlist-chip-remove svg { width: 12px; height: 12px }'
);
// Пункты «Библиотека» и «Браузер» несут ведущие значки; у «Браузера» — та же
// иконка окна, что у вкладок, чтобы пункт и его вкладки читались одной семьёй.
const navMarkup = (tabName) => {
  const at = srcHtml.indexOf(`data-tab="${tabName}"`);
  const open = srcHtml.lastIndexOf('<button', at);
  const close = srcHtml.indexOf('</button>', at);
  return srcHtml.slice(open, close);
};
const navIcons = ['local', 'browser'].filter((name) => navMarkup(name).includes('class="nav-icon"'));
check(
  'both sidebar tabs carry a leading icon',
  navIcons.length === 2,
  navIcons.join(', ') || 'local, browser'
);
const browserGlyph = '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5a13 13 0 0 1 0 17M12 3.5a13 13 0 0 0 0 17"/>';
check(
  'the browser nav icon matches the browser tab icon',
  navMarkup('browser').includes(browserGlyph),
  'window glyph'
);
// «Библиотека» — официальный Octicon repo (книга с закладкой), залитый
// currentColor: глобальный svg-стиль рисует контуром и без fill.
check(
  'the library nav icon is the GitHub repo glyph',
  navMarkup('local').includes('M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75') &&
    navMarkup('local').includes('fill="currentColor"') &&
    navMarkup('local').includes('stroke="none"'),
  'Octicon repo'
);
// Та же иконка в шапке библиотеки, цветом текста.
const toolbarIconAt = srcHtml.indexOf('<span class="toolbar-icon">');
const toolbarIcon = srcHtml.slice(toolbarIconAt, srcHtml.indexOf('</span>', toolbarIconAt));
check(
  'the library toolbar icon is the GitHub repo glyph',
  toolbarIcon.includes('M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75') && toolbarIcon.includes('fill="currentColor"'),
  'Octicon repo'
);
check(
  'the library toolbar icon paints in the text color',
  /\.toolbar-icon\s*\{[^}]*color:\s*var\(--text\)/.test(srcCss),
  '.toolbar-icon { color: var(--text) }'
);
// Значок вкладки красится цветом подписи в обоих состояниях, а не серым.
check(
  'the browser tab icon paints in the text color',
  /\.browser-tab-select > svg:first-child\s*\{[^}]*stroke:\s*var\(--text\)/.test(srcCss) &&
    /\.browser-tab\.active \.browser-tab-select > svg:first-child\s*\{[^}]*stroke:\s*var\(--text\)/.test(srcCss),
  'stroke: var(--text)'
);
// var(--x) должен быть объявлен
const usedVars = new Set([...srcCss.matchAll(/var\(--([a-z-]+)\)/g)].map((m) => m[1]));
const definedVars = new Set([...srcCss.matchAll(/^\s*--([a-z-]+):/gm)].map((m) => m[1]));
check(
  'every CSS var is defined',
  [...usedVars].every((name) => definedVars.has(name)),
  [...usedVars].filter((v) => !definedVars.has(v)).join(', ') || `${usedVars.size} vars`
);
// Атрибут hidden должен оставаться авторитетным. Любая директива display в
// авторском CSS (сетка поля диалога, inline-flex кнопок .secondary) как правило
// более высокого уровня перебивает UA-правило [hidden], и элемент остаётся
// видимым: так поле имени торчало в диалоге удаления, а кнопки плейлистов —
// при невыбранном плейлисте. Глобальное правило с !important закрывает ловушку.
check(
  'the hidden attribute overrides author display rules',
  /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(srcCss),
  '[hidden] { display: none !important }'
);

/* ---------- 4. Переводы ---------- */

function tableKeys(block) {
  const start = srcI18n.indexOf(`${block}: {`);
  assert.ok(start >= 0, `${block} block not found`);
  let depth = 0;
  let open = srcI18n.indexOf('{', start);
  for (let i = open; i < srcI18n.length; i++) {
    if (srcI18n[i] === '{') depth++;
    else if (srcI18n[i] === '}') {
      depth--;
      if (depth === 0) {
        const keys = [...srcI18n.slice(open, i + 1).matchAll(/^\s{2,}([A-Za-z0-9_]+):/gm)].map((m) => m[1]);
        return keys;
      }
    }
  }
  throw new Error(`${block} block is not closed`);
}
const ruKeys = tableKeys('ru');
const enKeys = tableKeys('en');
check('ru/en key sets are identical', ruKeys.length === enKeys.length && ruKeys.every((k) => enKeys.includes(k)),
  `ru=${ruKeys.length} en=${enKeys.length}`);
const seen = new Set();
const duplicates = ruKeys.filter((k) => (seen.has(k) ? true : (seen.add(k), false)));
check('no duplicate keys inside ru', duplicates.length === 0, duplicates.join(', ') || '');
seen.clear();
const duplicatesEn = enKeys.filter((k) => (seen.has(k) ? true : (seen.add(k), false)));
check('no duplicate keys inside en', duplicatesEn.length === 0, duplicatesEn.join(', ') || '');

const usedKeys = [...new Set([
  ...[...srcRendererUi.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((m) => m[1]),
  ...[...srcHtml.matchAll(/data-i18n(?:-[a-z-]+)?="([A-Za-z0-9_]+)"/g)].map((m) => m[1]),
  ...[...srcI18n.slice(srcI18n.indexOf('function runtimeMessage')).matchAll(/t\('([A-Za-z0-9_]+)'/g)].map((m) => m[1]),
  ...[...srcI18n.slice(srcI18n.indexOf('function runtimeMessage')).matchAll(/\['[^']+',\s*'([A-Za-z0-9_]+)'\]/g)].map((m) => m[1])
])];
const undefinedKeys = [...usedKeys].filter((k) => !ruKeys.includes(k) || !enKeys.includes(k));
check(
  'every used key is defined in both tables',
  undefinedKeys.length === 0,
  undefinedKeys.join(', ') || `${usedKeys.size} keys`
);

const codes = [...new Set([...srcMain.matchAll(/discordConnectError\(\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]))];
const undefinedCodes = codes.filter((code) => !ruKeys.includes(code) || !enKeys.includes(code));
check(
  'every main-process error code is translated',
  undefinedCodes.length === 0,
  undefinedCodes.join(', ') || `${codes.length} codes`
);
// Плейсхолдеры должны совпадать в обоих языках.
const value = (block, key) => {
  const start = srcI18n.indexOf(`${block}: {`);
  const match = srcI18n.slice(start).match(new RegExp(`\\n\\s+${key}:\\s*'([^']*)'`));
  return match ? match[1] : '';
};
const placeholderMismatch = usedKeys.filter((key) => {
  const a = new Set((value('ru', key).match(/\{(\w+)\}/g) || []));
  const b = new Set((value('en', key).match(/\{(\w+)\}/g) || []));
  return a.size !== b.size || [...a].some((x) => !b.has(x));
});
check(
  'placeholders match between ru and en',
  placeholderMismatch.length === 0,
  placeholderMismatch.join(', ') || `${usedKeys.size} keys`
);

/* ---------- Итог ---------- */

if (failures.length) {
  process.stdout.write(`\n${failures.length} contract check(s) failed:\n`);
  for (const failure of failures) process.stdout.write(`  FAIL ${failure}\n`);
  process.exit(1);
}
process.stdout.write('\nAll contract checks passed.\n');
