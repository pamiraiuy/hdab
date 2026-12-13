// Без preload (например, страница открыта в браузере) моста нет: заглушка, чтобы интерфейс открывался.
if (!window.hdab) {
  const subscribe = () => {};
  const respond = () => Promise.resolve({});
  window.hdab = new Proxy({}, {
    get: (_, key) => (/^(on|send)/.test(String(key)) ? subscribe : respond)
  });
}

const audio = document.getElementById('audio');
// Состояние локального плеера решает, держать ли захват звука в главном процессе.
function setLocalAudioPlaying(playing) {
  document.querySelector('.nav[data-tab="local"]').classList.toggle('is-playing', playing);
  window.hdab.setLocalAudioPlaying(playing);
}
audio.addEventListener('play', () => setLocalAudioPlaying(true));
audio.addEventListener('pause', () => setLocalAudioPlaying(false));
audio.addEventListener('ended', () => setLocalAudioPlaying(false));
audio.addEventListener('error', () => setLocalAudioPlaying(false));
const list = document.getElementById('track-list');
const playBtn = document.getElementById('play');
const browserUrlInput = document.getElementById('browser-url');
const browserBackButton = document.getElementById('browser-back');
const browserViewFrame = document.getElementById('browser-view-frame');
const browserEmptyState = document.getElementById('browser-empty');
const browserTabsList = document.getElementById('browser-tabs');
const newBrowserTabButton = document.getElementById('new-browser-tab');
const browserAudioStatus = document.getElementById('browser-audio-status');
const browserForm = document.getElementById('browser-form');
const browserGoButton = document.querySelector('.browser-go');
const musicVolumeControl = document.getElementById('music-volume');
const browserVolumeControl = document.getElementById('browser-volume');
const playerBar = document.querySelector('.player-bar');
const i18n = window.hdabI18n;

// Чистые помощники живут в renderer-core.js: без DOM и состояния их можно
// проверять напрямую в Node. Деструктуризация оставляет привычные короткие
// имена в остальном коде.
const {
  nextTrackIndex, prevTrackIndex, fmt, escapeHtml, toFileUrl,
  clampVolume, volumeAfterWheel, createVolumeSaver,
  THEME_DEFAULTS, THEME_DEFAULT_HIGHLIGHT_STRENGTH,
  themeColor, themeMix, themeAlpha, themeStrength, themeColorScheme,
  formatAppVersion
} = window.hdabRendererCore;

let current = -1;
// Плеер создаётся ниже, когда объявлены все его зависимости. До этого
// renderPlayer() не вызывается, но optional chaining оставляет порядок
// безопасным и для тестов, которые собирают renderer.js по срезам.
let player = null;
let library = null;
let browser = null;
let discord = null;
// Громкость браузерных источников хранится в main; здесь дублируется для
// новых захватов (их стартовая громкость — текущая, а не дефолтная).
let browserVolume = 1;
let currentSubtitleKey = 'playerChoose';
let libraryReadyPromise = Promise.resolve();
const playlistsBar = document.getElementById('playlists-bar');
const libraryTitle = document.getElementById('library-title');
const createPlaylistButton = document.getElementById('create-playlist');
const renamePlaylistButton = document.getElementById('rename-playlist');
const addFilesButton = document.getElementById('add-files');

let activeSection = 'local';

// Состояние автообновления yt-dlp/FFmpeg: приходит из main-процесса и
// рисуется в настройках. Вне приложения мост отдаёт заглушку.
let updatesState = { components: {} };

function updateSourceLabel(source) {
  if (source === 'updated') return t('updatesSourceUpdated');
  return t('updatesSourceMissing');
}

function renderUpdateRow(baseId, component) {
  const version = document.getElementById(`${baseId}-version`);
  const source = document.getElementById(`${baseId}-source`);
  if (!version || !source) return;
  version.textContent = component?.version || t('updatesVersionUnknown');
  source.textContent = updateSourceLabel(component?.source);
}

function renderUpdates() {
  if (!document.getElementById('updates-status')) return;
  const components = updatesState?.components || {};
  renderUpdateRow('updates-ytdlp', components.ytDlp);
  renderUpdateRow('updates-ffmpeg', components.ffmpeg);

  const states = Object.values(components).filter(Boolean);
  const checking = states.find(item => item.status === 'checking');
  const downloading = states.find(item => item.status === 'downloading');
  const failed = states.find(item => item.status === 'error');
  const busy = Boolean(checking || downloading);
  const progressWrapper = document.querySelector('.updates-progress');
  const progressBar = document.getElementById('updates-progress');
  const checkButton = document.getElementById('updates-check');

  if (progressWrapper && progressBar) {
    progressWrapper.hidden = !busy || !downloading;
    progressBar.style.width = `${downloading?.progress || 0}%`;
  }
  if (checkButton) checkButton.disabled = busy;

  const status = document.getElementById('updates-status');
  if (checking) status.textContent = t('updatesChecking');
  else if (downloading) {
    status.textContent = downloading.progress > 0
      ? t('updatesDownloading', { component: t(`updatesComponent${downloading === components.ffmpeg ? 'Ffmpeg' : 'YtDlp'}`), percent: downloading.progress })
      : t('updatesDownloadingNoPercent');
  } else if (failed) {
    if (failed.errorCode === 'updatesSourceBusy') {
      // Перегруженный источник обновлений — не ошибка сети: не отправляем
      // пользователя проверять подключение и предлагаем просто повторить позже.
      status.textContent = t('updatesSourceBusy');
    } else {
      status.textContent = failed.errorCode === 'updatesDownloadInterrupted'
        ? t('updatesDownloadInterrupted')
        : t('updatesError', { error: t(failed.errorCode || 'updatesDownloadFailed') });
    }
  }
  else if (states.some(item => item.checkedAt)) status.textContent = t('updatesReady');
  else status.textContent = t('updatesDevNote');
}

// Диалоги вынесены в renderer-dialogs.js: они не знают о библиотеке,
// плеере или Discord и работают только с DOM и t().

function t(key, args) {
  return i18n.t(key, args);
}

function setPlayerSubtitle(key) {
  currentSubtitleKey = key;
  document.getElementById('track-subtitle').textContent = t(key);
}

function visibleTracks() {
  return library ? library.visibleTracks() : [];
}

function renderTracks() {
  library?.renderTracks();
}

const sectionRenderers = {
  dialog: () => renderAppDialog(),
  library: () => renderLibrary(),
  player: () => renderPlayer(),
  discord: () => renderDiscord(),
  browser: () => renderBrowser(),
  updates: () => renderUpdates()
};

function renderSection(name) {
  const render = sectionRenderers[name];
  if (render) render();
}

function renderAll() {
  for (const render of Object.values(sectionRenderers)) render();
}

function renderLibrary() {
  library?.render();
}

function setPlayButtonState(isPlaying) {
  playBtn.innerHTML = isPlaying
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h3v14H8zM14 5h3v14h-3z"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>';
  playBtn.setAttribute('aria-label', t(isPlaying ? 'pause' : 'play'));
  playBtn.title = t(isPlaying ? 'pause' : 'play');
}

function renderPlayer() {
  player?.updateModeButtons();
  const view = visibleTracks();
  if (current < 0 || current >= view.length) {
    document.getElementById('track-name').textContent = t('playerNothing');
    setPlayerSubtitle('playerChoose');
  } else {
    document.getElementById('track-name').textContent = view[current].name;
    if (currentSubtitleKey) {
      document.getElementById('track-subtitle').textContent = t(currentSubtitleKey);
    } else {
      currentSubtitleKey = view[current].extractedFromVideo ? 'audioExtractedSubtitle' : 'libraryAudioSubtitle';
      document.getElementById('track-subtitle').textContent = t(currentSubtitleKey);
    }
  }
  setPlayButtonState(!audio.paused && !audio.ended);
}

function renderDiscord() {
  discord?.render();
}

function renderBrowser() {
  browser?.render();
}

// Ползунки громкости независимы: «Музыка» — это элемент <audio> локального
// плеера (Discord слышит ровно столько же, capture gain локального источника
// всегда 1), «Браузер» — gain браузерных источников в скрытом микшере.
// Значение всегда отправляем в main — он держит его для будущих захватов
// и реконнектов. Приведение значения и шаг колеса — в renderer-core.js.
function applyMusicVolume(value) {
  audio.volume = value;
  const valueElement = document.getElementById('music-volume-value');
  if (valueElement) valueElement.textContent = `${Math.round(value * 100)}%`;
}

function applyBrowserVolume(value) {
  browserVolume = value;
  const valueElement = document.getElementById('browser-volume-value');
  if (valueElement) valueElement.textContent = `${Math.round(value * 100)}%`;
  window.hdab.setBrowserAudioVolume(value).catch(error => {
    console.error('Unable to update browser capture volume:', error);
  });
}

// Запись громкости откладывается на VOLUME_SAVE_DELAY_MS, а flush()
// сохраняет последнее значение немедленно (change/pagehide/beforeunload).
const musicVolumeSaver = createVolumeSaver(value => window.hdab.saveMusicVolume(value));
const browserVolumeSaver = createVolumeSaver(value => window.hdab.saveBrowserVolume(value));

function setMusicVolume(rawValue) {
  const value = clampVolume(rawValue, NaN);
  if (!Number.isFinite(value)) return;
  applyMusicVolume(value);
  musicVolumeSaver.schedule(value);
}

function setBrowserVolume(rawValue) {
  const value = clampVolume(rawValue, NaN);
  if (!Number.isFinite(value)) return;
  applyBrowserVolume(value);
  browserVolumeSaver.schedule(value);
}

function flushPendingVolumeSaves() {
  return Promise.all([musicVolumeSaver.flush(), browserVolumeSaver.flush()]);
}

// Колесо мыши: шаг и округление — в renderer-core.js (volumeAfterWheel).
// passive: false обязателен: на пассивном слушателе preventDefault
// игнорируется, и вместе с громкостью прокручивалась бы страница.
function attachVolumeWheel(container, control, apply) {
  if (!container || !control) return;
  container.addEventListener('wheel', event => {
    const next = volumeAfterWheel(control.value, event.deltaY);
    if (next === null) return;
    event.preventDefault();
    control.value = next;
    apply(next);
  }, { passive: false });
}

async function loadAndApplySavedVolume() {
  try {
    const { musicVolume, browserVolume } = await window.hdab.loadAudioVolume();
    musicVolumeControl.value = musicVolume;
    browserVolumeControl.value = browserVolume;
    applyMusicVolume(musicVolume);
    applyBrowserVolume(browserVolume);
  } catch (error) {
    console.error('Unable to load saved audio volume:', error);
  }
}

musicVolumeControl.addEventListener('input', event => setMusicVolume(event.target.value));
browserVolumeControl.addEventListener('input', event => setBrowserVolume(event.target.value));
// Отпускание ползунка и закрытие окна не должны ждать debounce: последнее
// значение пишется сразу. Колесо мыши change не вызывает, поэтому pagehide
// и beforeunload обязательны.
musicVolumeControl.addEventListener('change', flushPendingVolumeSaves);
browserVolumeControl.addEventListener('change', flushPendingVolumeSaves);
window.addEventListener('pagehide', flushPendingVolumeSaves);
window.addEventListener('beforeunload', flushPendingVolumeSaves);
// Колесо мыши над группой ползунка: 1% за щелчок. Слушатель на контейнере,
// а не на input: попасть курсором в тонкий ползунок сложнее, чем в подпись.
attachVolumeWheel(document.getElementById('music-volume-control'), musicVolumeControl, setMusicVolume);
attachVolumeWheel(document.getElementById('browser-volume-control'), browserVolumeControl, setBrowserVolume);
loadAndApplySavedVolume();

function updateNavHighlight() {
  document.querySelectorAll('.nav').forEach(item => {
    const active = item.dataset.tab === activeSection;
    item.classList.toggle('active', active);
  });
}

function navigateToTab(tab) {
  if (!['local', 'browser', 'settings'].includes(tab)) return;
  if (tab === 'settings' && activeSection !== 'settings') {
    discord?.setDiscordConnectionMode('auto');
  }
  activeSection = tab;
  document.querySelectorAll('main .panel').forEach(panel => panel.classList.add('hidden'));
  document.getElementById(`${tab}-panel`).classList.remove('hidden');
  // Панель локального плеера нужна только в Library: на других вкладках она отнимала место.
  playerBar.classList.toggle('hidden', tab !== 'local');
  updateNavHighlight();
}

document.querySelectorAll('[data-tab]').forEach(button => {
  button.addEventListener('click', () => {
    // Пункт «Браузер» просто открывает панель: вкладки не создаются.
    navigateToTab(button.dataset.tab);
  });
});

// Загрузка видео из строки в шапке: ссылка → yt-dlp → папка Загрузок.
// Прогресс приходит событиями от главного процесса.
const ytdlpUrlInput = document.getElementById('ytdlp-url');
const ytdlpDownloadButton = document.getElementById('ytdlp-download');
const ytdlpCancelButton = document.getElementById('ytdlp-cancel');
const ytdlpStatus = document.getElementById('ytdlp-status');
const ytdlpButtonLabel = ytdlpDownloadButton.querySelector('span[data-i18n="ytdlpDownload"]');
let ytdlpBusy = false;

// Статус загрузки показывается прямо на кнопке. Рядом с кнопкой текста нет,
// а скрытый <p> остаётся только для скринридера и подробностей ошибки.
function setYtdlpButtonKey(key, args = {}) {
  const label = t(key, args);
  if (ytdlpButtonLabel) ytdlpButtonLabel.textContent = label;
  ytdlpDownloadButton.title = label;
  ytdlpDownloadButton.setAttribute('aria-label', label);
}

function setYtdlpStatusKey(key, args = {}) {
  ytdlpStatus.textContent = t(key, args);
}

// После «Готово»/«Ошибка» возвращаем исходный текст кнопки, как только
// пользователь снова начинает работать с полем ссылки.
function resetYtdlpButtonIfIdle() {
  if (ytdlpBusy) return;
  setYtdlpButtonKey('ytdlpDownload');
  ytdlpStatus.textContent = '';
}

// Любое следующее взаимодействие с полем ссылки возвращает кнопке обычный вид.
// Клик по ссылке тоже разблокирует «Скачать» после отмены: пользователь
// осознанно нажимает на поле, а не по кнопке.
ytdlpUrlInput.addEventListener('focus', resetYtdlpButtonIfIdle);
ytdlpUrlInput.addEventListener('click', resetYtdlpButtonIfIdle);
ytdlpUrlInput.addEventListener('input', resetYtdlpButtonIfIdle);

document.getElementById('ytdlp-form').addEventListener('submit', async event => {
  event.preventDefault();
  const url = ytdlpUrlInput.value.trim();
  if (!url) {
    setYtdlpButtonKey('ytdlpButtonEmpty');
    setYtdlpStatusKey('ytdlpButtonEmpty');
    ytdlpUrlInput.focus();
    return;
  }
  ytdlpBusy = true;
  ytdlpDownloadButton.disabled = true;
  // Кнопка отмены видна только во время загрузки: после отмены или ошибки
  // она исчезает, чтобы не приглашать к пустому действию.
  ytdlpCancelButton.hidden = false;
  setYtdlpButtonKey('ytdlpButtonStarting');
  setYtdlpStatusKey('ytdlpButtonStarting');
  try {
    const result = await window.hdab.downloadVideo(url);
    if (result?.ok) {
      // Успех — просто «Готово»: полный путь до Загрузок известен только main-процессу.
      setYtdlpButtonKey('ytdlpButtonDone');
      setYtdlpStatusKey('ytdlpButtonDone');
    } else if (result?.code === 'downloadCancelled') {
      // Отмена пользователем — не сбой: кнопка сразу возвращается в обычное
      // состояние, чтобы новую загрузку можно было начать немедленно.
      // Статус (для скринридера) сообщает, что загрузка отменена.
      setYtdlpButtonKey('ytdlpDownload');
      setYtdlpStatusKey('ytdlpButtonCancelled');
    } else {
      setYtdlpButtonKey('ytdlpButtonError');
      // Сообщение приходит из main на русском: без runtimeMessage в EN-режиме
      // в статусе оставался бы русский текст (например, «Приложение закрывается.»).
      setYtdlpStatusKey('ytdlpFailed', { error: i18n.runtimeMessage(result?.message || '') });
    }
  } catch (error) {
    console.error('Video download failed:', error);
    setYtdlpButtonKey('ytdlpButtonError');
    setYtdlpStatusKey('ytdlpFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
  } finally {
    ytdlpBusy = false;
    // После любого исхода (успех/отмена/ошибка) кнопка разблокирована:
    // блокировка после отмены ломала повторную загрузку.
    ytdlpDownloadButton.disabled = false;
    ytdlpCancelButton.hidden = true;
  }
});

// Отмена активной загрузки: main гасит дерево yt-dlp и удаляет недокачанные
// файлы; отложенный downloadVideo отклоняется кодом downloadCancelled.
ytdlpCancelButton.addEventListener('click', () => {
  if (!ytdlpBusy) return;
  window.hdab.cancelVideoDownload().then(result => {
    // main не нашёл живой загрузки — это диагностический случай: кнопка
    // нажата во время загрузки, но процесс не зарегистрирован. Показать
    // честно и заметно, а не молчать.
    if (result && result.cancelled === 0) {
      setYtdlpButtonKey('ytdlpCancelNothing');
      setYtdlpStatusKey('ytdlpCancelNothing');
    }
  }).catch(error => {
    // Ошибка самой отмены не должна исчезать в консоли: показать её
    // прямо на кнопке — статус-абзац скрыт для глаза.
    console.error('Video download cancellation failed:', error);
    const message = i18n.runtimeMessage(error.message || String(error));
    if (ytdlpButtonLabel) ytdlpButtonLabel.textContent = message;
    setYtdlpStatusKey('ytdlpFailed', { error: message });
  });
});

// События прогресса: тот же URL скачивается одним вызовом, поэтому дополняем
// строку статуса, не трогая поле ввода.
window.hdab.onYtDlpProgress(payload => {
  if (payload.phase === 'progress') {
    // Остаток времени показываем только когда yt-dlp его прислал: локализуем
    // целиком строку, а не склеиваем русские слова в JS.
    setYtdlpButtonKey('ytdlpButtonProgress', { percent: payload.percent });
    setYtdlpStatusKey('ytdlpButtonProgress', { percent: payload.percent });
  } else if (payload.phase === 'merging') {
    setYtdlpButtonKey('ytdlpButtonMerging');
    setYtdlpStatusKey('ytdlpButtonMerging');
  } else if (payload.phase === 'error') {
    setYtdlpButtonKey('ytdlpButtonError');
    setYtdlpStatusKey('ytdlpFailed', { error: i18n.runtimeMessage(payload.message || '') });
  }
});

window.hdab.onUpdateStatus(state => {
  updatesState = state || { components: {} };
  renderUpdates();
});

document.getElementById('updates-check').addEventListener('click', async () => {
  const checkButton = document.getElementById('updates-check');
  checkButton.disabled = true;
  try {
    updatesState = await window.hdab.checkUpdates();
  } catch (error) {
    console.error('Component update check failed:', error);
    await showAppAlert(() => t('updatesCheckFailed', { error: i18n.runtimeMessage(error.message || String(error)) }));
  } finally {
    // disabled принадлежит renderUpdates(): если проверка вернула снимок с
    // идущей загрузкой, кнопка обязана остаться выключенной.
    renderUpdates();
  }
});

(async () => {
  try {
    updatesState = await window.hdab.getUpdatesState();
  } catch (error) {
    console.error('Unable to load component update state:', error);
  }
  renderUpdates();
})();

// Палитра и её вычисления — в renderer-core.js; здесь остаётся применение
// токенов к DOM.
function setHighlightStrengthLabel(value) {
  const output = document.getElementById('theme-highlight-strength-value');
  if (output) output.textContent = `${themeStrength(value)}%`;
}

function applyTheme(theme) {
  if (!theme || !theme.colors) return;
  const source = theme.colors;
  const bg = themeColor(source.bg, THEME_DEFAULTS.bg);
  const sidebar = themeColor(source.interface, THEME_DEFAULTS.interface);
  const surface = themeColor(source.interface2, THEME_DEFAULTS.interface2);
  const interface3 = themeColor(source.interface3, THEME_DEFAULTS.interface3);
  const button = themeColor(source.button, THEME_DEFAULTS.button);
  const line = themeColor(source.line, THEME_DEFAULTS.line);
  const text = themeColor(source.text, THEME_DEFAULTS.text);
  const highlight = themeColor(source.highlight, THEME_DEFAULTS.highlight);
  const strength = themeStrength(theme.highlightStrength);
  const style = document.documentElement.style;
  const set = (name, value) => style.setProperty(name, value);

  // Фон: сам фон и утопленные поверхности (поля, дорожки прогресса).
  set('--bg', bg);
  set('--inset', bg);
  // Интерфейс: сайдбар и полупрозрачная шапка.
  set('--sidebar', sidebar);
  set('--topbar', themeAlpha(sidebar, 92));
  // Поверхности: карточки и производные от них поднятые/hover-состояния.
  set('--surface', surface);
  set('--surface-raised', themeMix(surface, 97, text));
  set('--surface-hover', themeMix(surface, 95, text));
  set('--interface3', interface3);
  // Кнопки: «Кнопки» дают базовый тон, «Подсветка» подмешивается во все
  // состояния, поэтому цвет и яркость подсветки видны на каждой кнопке,
  // а не только на вкладках сайдбара. Доли 14/18/26/40% и 45% рамки задают
  // заметное, но не «залитое» состояние; яркость масштабирует их линейно.
  // --btn-surface — спокойный фон боковых кнопок: подсветка в нём едва видна,
  // но при смене цвета и яркости он тоже меняется.
  set('--accent', button);
  set('--btn-bg', themeMix(highlight, Math.round(strength * 0.14), button));
  set('--btn-bg-primary', themeMix(highlight, Math.round(strength * 0.18), button));
  set('--btn-bg-hover', themeMix(highlight, Math.round(strength * 0.26), button));
  set('--btn-bg-active', themeMix(highlight, Math.round(strength * 0.4), button));
  set('--btn-surface', themeMix(highlight, Math.round(strength * 0.06), interface3));
  set('--btn-border-hover', themeAlpha(highlight, Math.round(strength * 0.45)));
  // Обводки: пикер хранит только цвет, три уровня прозрачности задаёт тема.
  set('--line', themeAlpha(line, 14));
  set('--line-strong', themeAlpha(line, 22));
  set('--line-soft', themeAlpha(line, 7));
  // Текст и все производные от него акценты.
  set('--text', text);
  set('--muted', text);
  set('--subtle', text);
  set('--accent-bright', themeMix(text, 84, bg));
  set('--accent-soft', themeAlpha(text, 10));
  // Подсветка активных кнопок: цвет из темы, яркость задаёт прозрачность.
  // Заливку и hover кладём полупрозрачным слоем поверх базового тона, чтобы
  // при нулевой яркости кнопка оставалась различимой, но без цветного свечения.
  set('--highlight', highlight);
  set('--highlight-bar', themeAlpha(highlight, strength));
  set('--highlight-soft', themeAlpha(highlight, Math.round(strength * 0.2)));
  set('--highlight-fill', themeAlpha(highlight, Math.round(strength * 0.22)));
  set('--highlight-hover', themeAlpha(highlight, Math.round(strength * 0.1)));
  // Затемнение под модальными диалогами выводится из фона.
  set('--scrim', `color-mix(in srgb, ${themeMix(bg, 30, '#000')} 70%, transparent)`);
  // Нативные контролы следуют яркости фона, а не жёсткому dark.
  const scheme = themeColorScheme(bg);
  if (scheme) style.colorScheme = scheme;
}

async function loadAndApplySavedTheme() {
  try {
    const saved = await window.hdab.loadTheme();
    if (saved) {
      applyTheme(saved);
      const bgInput = document.getElementById('theme-bg');
      const interfaceInput = document.getElementById('theme-interface');
      const interface2Input = document.getElementById('theme-interface2');
      const interface3Input = document.getElementById('theme-interface3');
      const buttonInput = document.getElementById('theme-button');
      const lineInput = document.getElementById('theme-line');
      const textInput = document.getElementById('theme-text');
      const highlightInput = document.getElementById('theme-highlight');
      const highlightStrengthInput = document.getElementById('theme-highlight-strength');
      if (bgInput) bgInput.value = saved.colors.bg;
      if (interfaceInput) interfaceInput.value = saved.colors.interface;
      if (interface2Input) interface2Input.value = saved.colors.interface2;
      if (interface3Input) interface3Input.value = saved.colors.interface3;
      if (buttonInput) buttonInput.value = saved.colors.button;
      if (lineInput) lineInput.value = saved.colors.line;
      if (textInput) textInput.value = saved.colors.text;
      if (highlightInput) highlightInput.value = saved.colors.highlight;
      if (highlightStrengthInput) highlightStrengthInput.value = String(themeStrength(saved.highlightStrength));
      setHighlightStrengthLabel(saved.highlightStrength);
    }
  } catch (error) {
    console.error('Unable to load saved theme:', error);
  }
}

async function loadAndApplySavedLanguage() {
  try {
    const saved = await window.hdab.loadUiLanguage();
    i18n.setLanguage(saved?.language === 'en' ? 'en' : 'ru');
  } catch (error) {
    console.error('Unable to load saved interface language:', error);
    i18n.setLanguage('ru');
  }
  renderAll();
}

const languageReadyPromise = loadAndApplySavedLanguage();
const themeReadyPromise = loadAndApplySavedTheme();
document.getElementById('language-switch').addEventListener('click', async event => {
  const button = event.target.closest('[data-language]');
  if (!button) return;
  await languageReadyPromise;
  const nextLanguage = button.dataset.language;
  i18n.setLanguage(nextLanguage);
  renderAll();
  try {
    await window.hdab.saveUiLanguage(nextLanguage);
  } catch (error) {
    console.error('Unable to save interface language:', error);
    await showAppAlert(() => t('languageSaveFailed'));
  }
});

const themeInputs = {
  bg: document.getElementById('theme-bg'),
  interface: document.getElementById('theme-interface'),
  interface2: document.getElementById('theme-interface2'),
  interface3: document.getElementById('theme-interface3'),
  button: document.getElementById('theme-button'),
  line: document.getElementById('theme-line'),
  text: document.getElementById('theme-text'),
  highlight: document.getElementById('theme-highlight')
};
const highlightStrengthInput = document.getElementById('theme-highlight-strength');
const themeResetButton = document.getElementById('theme-reset');
const themeStatus = document.getElementById('theme-status');

function setThemeStatus(key, args = {}) {
  if (themeStatus) themeStatus.textContent = t(key, args);
}

// Готовый текст статуса: ошибки сохранения темы приходят из main уже
// локализованными («Не удалось сохранить тему…»), runtimeMessage снимает
// IPC-обёртку Electron и переводит их в EN. Через ключ themeSaveFailed
// текст дублировался бы: домен уже содержит ту же фразу.
function setThemeStatusText(text) {
  if (themeStatus) themeStatus.textContent = text;
}

function readThemeInputs() {
  const colors = {};
  for (const [key, input] of Object.entries(themeInputs)) {
    if (input && input.value) colors[key] = input.value;
  }
  return {
    name: 'custom',
    colors,
    highlightStrength: highlightStrengthInput ? Number(highlightStrengthInput.value) : THEME_DEFAULT_HIGHLIGHT_STRENGTH
  };
}

async function saveCurrentTheme() {
  const theme = readThemeInputs();
  try {
    await window.hdab.saveTheme(theme);
    applyTheme(theme);
    setThemeStatus('');
  } catch (error) {
    console.error('Unable to save theme:', error);
    setThemeStatusText(i18n.runtimeMessage(error.message || String(error)));
  }
}

for (const input of Object.values(themeInputs)) {
  if (!input) continue;
  // Живой предпросмотр и сохранение идут через один и тот же applyTheme:
  // отдельная ветка на каждый токен уже расходилась с ним.
  input.addEventListener('input', () => {
    applyTheme(readThemeInputs());
    setThemeStatus('');
  });
  input.addEventListener('change', saveCurrentTheme);
}

if (highlightStrengthInput) {
  highlightStrengthInput.addEventListener('input', () => {
    setHighlightStrengthLabel(highlightStrengthInput.value);
    applyTheme(readThemeInputs());
    setThemeStatus('');
  });
  highlightStrengthInput.addEventListener('change', saveCurrentTheme);
}

if (themeResetButton) {
  themeResetButton.addEventListener('click', async () => {
    const theme = {
      name: 'default',
      highlightStrength: THEME_DEFAULT_HIGHLIGHT_STRENGTH,
      colors: { ...THEME_DEFAULTS }
    };
    try {
      await window.hdab.saveTheme(theme);
      applyTheme(theme);
      for (const [key, input] of Object.entries(themeInputs)) {
        if (input) input.value = THEME_DEFAULTS[key];
      }
      if (highlightStrengthInput) highlightStrengthInput.value = String(THEME_DEFAULT_HIGHLIGHT_STRENGTH);
      setHighlightStrengthLabel(THEME_DEFAULT_HIGHLIGHT_STRENGTH);
      setThemeStatus('');
    } catch (error) {
      console.error('Unable to reset theme:', error);
      setThemeStatusText(i18n.runtimeMessage(error.message || String(error)));
    }
  });
}

// Интерфейс Discord живёт в renderer-discord.js: модуль владеет DOM настроек
// и состоянием подключения.
discord = window.hdabRendererDiscord.createDiscord({
  documentRef: document,
  bridge: window.hdab,
  t,
  i18n,
  botTokenInput: document.getElementById('bot-token'),
  guildSelect: document.getElementById('guild-select'),
  channelSelect: document.getElementById('channel-select'),
  discoverGuildsButton: document.getElementById('discover-guilds'),
  connectionModeAuto: document.getElementById('connection-mode-auto'),
  connectionModeManual: document.getElementById('connection-mode-manual'),
  automaticPicker: document.getElementById('automatic-picker'),
  manualIds: document.getElementById('manual-ids'),
  guildIdInput: document.getElementById('guild-id'),
  channelIdInput: document.getElementById('channel-id'),
  connectButton: document.getElementById('connect'),
  disconnectButton: document.getElementById('disconnect'),
  discordMessage: document.getElementById('discord-message'),
  discoveryStatus: document.getElementById('discovery-status'),
  statusDot: document.getElementById('status-dot'),
  connectionLabel: document.getElementById('connection-label')
});

browser = window.hdabRendererBrowser.createBrowser({
  documentRef: document,
  bridge: window.hdab,
  t,
  i18n,
  browserUrlInput,
  browserBackButton,
  browserViewFrame,
  browserEmptyState,
  browserTabsList,
  newBrowserTabButton,
  browserAudioStatus,
  browserForm,
  browserGoButton,
  navigateToTab,
  updateNavHighlight,
  getBrowserVolume: () => browserVolume
});

// Библиотека создаётся до первого renderAll: он рисует её секцию. Плеер
// создаётся ниже — библиотека получает ленивый вызов playIndex на случай
// отката неудачного удаления.
library = window.hdabRendererLibrary.createLibrary({
  audio,
  list,
  libraryPanel: document.getElementById('local-panel'),
  playlistsBar,
  libraryTitle,
  createPlaylistButton,
  renamePlaylistButton,
  addFilesButton,
  trackName: document.getElementById('track-name'),
  bridge: window.hdab,
  t,
  i18n,
  escapeHtml,
  toFileUrl,
  documentRef: document,
  showAppPrompt,
  showAppDialog,
  showAppAlert,
  renderSection,
  setPlayButtonState,
  setPlayerSubtitle,
  getCurrent: () => current,
  setCurrent: value => { current = value; },
  playIndex: index => player?.playIndex(index),
  waitForReady: () => libraryReadyPromise,
  windowRef: window
});
library.bindEvents();

discord.bindEvents();

libraryReadyPromise = (async () => {
  await languageReadyPromise;
  await themeReadyPromise;
  await discord.restoreDiscordSettings();
  await library.restoreLibrary({ selectFirst: true });
})();

i18n.setLanguage('ru');
renderAll();

// Плеер живёт в renderer-player.js: он получает DOM-узлы и колбэки, а индекс
// current остаётся здесь, потому что его читают библиотека и перетаскивание.
player = window.hdabRendererPlayer.createPlayer({
  audio,
  playBtn,
  controls: {
    trackName: document.getElementById('track-name'),
    prev: document.getElementById('prev'),
    next: document.getElementById('next'),
    shuffle: document.getElementById('shuffle'),
    repeat: document.getElementById('repeat'),
    repeatBadge: document.getElementById('repeat-badge'),
    seek: document.getElementById('seek'),
    currentTime: document.getElementById('current-time'),
    duration: document.getElementById('duration')
  },
  t,
  fmt,
  nextTrackIndex,
  prevTrackIndex,
  visibleTracks,
  renderTracks,
  setPlayButtonState,
  setPlayerSubtitle,
  getCurrent: () => current,
  setCurrent: value => { current = value; },
  documentRef: document
});
player.bindEvents();
player.updateModeButtons();
browser.bindEvents();
// Изначально вкладок нет: панель браузера показывает подсказку.
browser.updateEmptyState();

// Версия приложения приходит из package.json через main-процесс: разметка
// держит только понятное значение до ответа. Никаких вычислений от источника
// сборки — версию меняет владелец проекта явно, под релиз.
function renderAppVersion(info) {
  const badge = document.getElementById('app-version');
  if (badge) badge.textContent = formatAppVersion(info);
}
window.hdab.loadAppInfo()
  .then(renderAppVersion)
  .catch(error => console.error('Unable to read the application version:', error));