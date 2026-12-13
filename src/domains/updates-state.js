/**
 * Общее состояние домена обновлений внешних компонентов.
 *
 * Единственный источник правды для мутабельных слотов: летящие запросы и
 * процессы, таймеры, флаг занятости компонента, очередь проверок, главное
 * окно и guard завершения, состояние компонентов для UI. Подмодули
 * (updates-versioning, updates-storage, updates-network, updates-release)
 * и фасад component-updates.js читают и пишут состояние только здесь,
 * поэтому циклических импортов между ними нет.
 */

const { app } = require('electron');

const GITHUB_RELEASE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com'
]);
const FFMPEG_RELEASE_HOSTS = GITHUB_RELEASE_HOSTS;
const FFMPEG_CHECKSUMS_NAME = 'checksums.sha256';

const COMPONENTS = {
  ytDlp: {
    id: 'yt-dlp',
    executableName: 'yt-dlp.exe',
    minimumDownloadBytes: 10_000_000
  },
  ffmpeg: {
    id: 'ffmpeg',
    executableName: 'ffmpeg.exe',
    minimumDownloadBytes: 5_000_000
  }
};

// Летящая работа, которую abortActiveOperations гасит при выходе приложения.
const activeRequests = new Set();
const activeProcesses = new Set();
const activeOperations = new Set();
const timers = new Map();
const busyComponents = new Set();

// Все проверки и загрузки идут одной очередью: yt-dlp и FFmpeg не должны
// скачиваться параллельно, если стартовая проверка ещё выполняется.
let updateQueue = Promise.resolve();
function getUpdateQueue() {
  return updateQueue;
}
function setUpdateQueue(next) {
  updateQueue = next;
}

// Инъекции из main-процесса.
let mainWindow = null;
let shutdownStartedProvider = () => false;

function setMainWindow(window) {
  mainWindow = window || null;
}
function setShutdownGuard(provider) {
  shutdownStartedProvider = typeof provider === 'function' ? provider : () => false;
}
function shutdownStarted() {
  return shutdownStartedProvider();
}

function emptyState() {
  return {
    status: 'idle',
    version: '',
    path: '',
    source: 'missing',
    latest: '',
    progress: 0,
    errorCode: '',
    checkedAt: null
  };
}

const componentState = {
  ytDlp: emptyState(),
  ffmpeg: emptyState()
};

function publishState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('updates:status', getStateSnapshot());
}

function patchState(name, patch) {
  componentState[name] = { ...componentState[name], ...patch };
  publishState();
}

function getStateSnapshot() {
  return {
    app: {
      version: app.getVersion(),
      packaged: app.isPackaged,
      platform: process.platform
    },
    components: {
      ytDlp: { ...componentState.ytDlp },
      ffmpeg: { ...componentState.ffmpeg }
    }
  };
}

const KNOWN_UPDATE_ERROR_CODES = new Set([
  'updatesNetworkFailed',
  'updatesSourceBusy',
  'updatesChecksumFailed',
  'updatesVersionUnknown',
  'updatesDownloadFailed',
  'updatesExtractFailed',
  'updatesMissingTool',
  'updatesReleaseUnknown',
  'updatesErrorVersion',
  'updatesDownloadInterrupted',
  'applicationClosing'
]);

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT'
]);

function isInterruptedError(error) {
  const code = String(error?.code || '');
  if (code === 'ECONNABORTED') return true;
  return /aborted|interrupted|Application is closing/i.test(String(error?.message || ''));
}

function isNetworkError(error) {
  const code = String(error?.code || '');
  if (NETWORK_ERROR_CODES.has(code)) return true;
  return /timed out|redirect|HTTP \d{3}|Only HTTPS|TLS|certificate|socket/i.test(String(error?.message || ''));
}

// Сетевой сбой должен показывать «сеть недоступна», а не общий «не удалось
// скачать». Неизвестные коды не должны утекать в интерфейс как ENOENT/EPIPE.
function updateErrorCodeForError(error) {
  const code = String(error?.code || '');
  if (KNOWN_UPDATE_ERROR_CODES.has(code)) return code;
  if (isInterruptedError(error)) return 'updatesDownloadInterrupted';
  if (isNetworkError(error)) return 'updatesNetworkFailed';
  if (code === 'ENOENT') return 'updatesMissingTool';
  if (code === 'ENOSPC' || code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') return 'updatesDownloadFailed';
  return 'updatesDownloadFailed';
}

module.exports = {
  setMainWindow,
  setShutdownGuard,
  shutdownStarted,
  publishState,
  patchState,
  getStateSnapshot,
  componentState,
  getUpdateQueue,
  setUpdateQueue,
  updateErrorCodeForError,
  activeRequests,
  activeProcesses,
  activeOperations,
  timers,
  busyComponents,
  COMPONENTS,
  GITHUB_RELEASE_HOSTS,
  FFMPEG_RELEASE_HOSTS,
  FFMPEG_CHECKSUMS_NAME
};