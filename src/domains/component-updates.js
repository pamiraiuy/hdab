/**
 * Домен обновлений внешних компонентов — фасад.
 *
 * yt-dlp и FFmpeg — отдельные исполняемые файлы, поэтому их можно обновлять
 * без переустановки приложения. Версии хранятся в профиле пользователя
 * (%APPDATA%/hdab/components), а встроенные бинарники остаются
 * резервным вариантом: сеть может быть недоступна, а загрузка обязана работать.
 *
 * Реализация разложена на подмодули: updates-state.js — мутабельное
 * состояние и классификация ошибок, updates-versioning.js — чистый разбор
 * версий и хешей, updates-storage.js — хранилище в профиле,
 * updates-network.js — запуск процессов и HTTPS-слой, updates-release.js —
 * поиск релизов и установка. Этот файл сохраняет прежний публичный API
 * домена: main.js и тесты продолжают импортировать только его.
 */
const {
  COMPONENTS,
  activeRequests,
  activeProcesses,
  activeOperations,
  timers,
  busyComponents,
  getUpdateQueue,
  setUpdateQueue,
  setMainWindow,
  setShutdownGuard,
  shutdownStarted,
  publishState,
  patchState,
  componentState,
  getStateSnapshot,
  updateErrorCodeForError
} = require('./updates-state.js');
const {
  compareVersions,
  parseYtDlpReleaseTag,
  parseSha512Sums,
  parseChecksumFile,
  parseVersionFromExecutable,
  isSafeComponentRelativePath,
  parseFfmpegReleaseAsset,
  parseFfmpegReleaseVersionFromAssetName,
  isTrustedFfmpegAssetUrl,
  parseFfmpegReleaseAssets,
  buildVersionDirectoryName
} = require('./updates-versioning.js');
const {
  executableVersionSafe
} = require('./updates-network.js');
const {
  getComponentExecutable,
  resolveActiveComponentSync,
  readCurrentEntry,
  cleanupStaleDownloads
} = require('./updates-storage.js');
const {
  fetchReleaseInfo,
  downloadAndInstallComponent
} = require('./updates-release.js');

// --- Orchestration ---

async function getState() {
  for (const name of Object.keys(COMPONENTS)) {
    const active = resolveActiveComponentSync(name);
    let version = active.version || componentState[name].version || '';
    if (!version && active.path) {
      try { version = await executableVersionSafe(name, active.path); } catch { version = ''; }
    }
    componentState[name] = {
      ...componentState[name],
      version,
      path: active.path || '',
      source: active.source
    };
  }
  publishState();
  return getStateSnapshot();
}

async function runComponentCheck(name) {
  if (!COMPONENTS[name]) throw new Error(`Unknown component: ${name}`);
  if (busyComponents.has(name)) return getStateSnapshot().components[name];
  if (shutdownStarted()) {
    const error = new Error('Application is closing.');
    error.code = 'applicationClosing';
    throw error;
  }
  // Флаг отключения обновлений гасит и сетевую проверку: он означает
  // «обновления компонентов выключены» (тестовый прогон, офлайн-окружение).
  // Раньше его честно проверял только initialize(), и ручная проверка из
  // настроек всё равно уходила в сеть.
  if (process.env.HDAB_DISABLE_COMPONENT_UPDATES === '1') {
    return getStateSnapshot().components[name];
  }

  busyComponents.add(name);
  cleanupStaleDownloads(name);
  patchState(name, { status: 'checking', progress: 0, latest: '', errorCode: '' });
  try {
    const info = await fetchReleaseInfo(name);
    patchState(name, { latest: info.version });

    const current = readCurrentEntry(name);
    const active = resolveActiveComponentSync(name);
    const needsDownload = !current
      || compareVersions(info.version, current.version) > 0
      || (current.checksum && info.checksum && current.checksum !== info.checksum);

    if (!needsDownload) {
      patchState(name, {
        status: 'ready',
        version: active.version || info.version,
        path: active.path || '',
        source: active.source,
        progress: 100,
        errorCode: '',
        checkedAt: new Date().toISOString()
      });
      return getStateSnapshot().components[name];
    }

    patchState(name, { status: 'downloading', progress: 0, errorCode: '' });
    const downloadOperation = downloadAndInstallComponent(name, info);
    activeOperations.add(downloadOperation);
    try {
      await downloadOperation;
    } finally {
      activeOperations.delete(downloadOperation);
    }
    const installed = resolveActiveComponentSync(name);
    patchState(name, {
      status: 'ready',
      version: installed.version || info.version,
      path: installed.path || '',
      source: installed.source,
      latest: info.version,
      progress: 100,
      errorCode: '',
      checkedAt: new Date().toISOString()
    });
    return getStateSnapshot().components[name];
  } catch (error) {
    console.warn(`Component update failed for ${COMPONENTS[name].id}:`, {
      message: error?.message,
      code: error?.code,
      exitCode: error?.exitCode,
      nativeErrorCode: error?.code,
      stdout: error?.stdout ? String(error.stdout).slice(0, 2000) : undefined,
      stderr: error?.stderr ? String(error.stderr).slice(0, 2000) : undefined
    });
    patchState(name, {
      status: 'error',
      progress: 0,
      errorCode: updateErrorCodeForError(error),
      checkedAt: new Date().toISOString()
    });
    throw error;
  } finally {
    busyComponents.delete(name);
  }
}

function checkComponent(name) {
  const task = getUpdateQueue().then(() => runComponentCheck(name), () => runComponentCheck(name));
  setUpdateQueue(task.catch(() => {}));
  return task;
}

async function checkAll() {
  const results = {};
  for (const name of ['ytDlp', 'ffmpeg']) {
    try {
      results[name] = await checkComponent(name);
    } catch {
      results[name] = getStateSnapshot().components[name];
    }
  }
  return { ...getStateSnapshot(), results };
}

// --- Scheduling and shutdown ---

async function runStartupChecks() {
  for (const name of ['ytDlp', 'ffmpeg']) {
    if (shutdownStarted()) return;
    try {
      await checkComponent(name);
    } catch {
      // Состояние ошибки уже опубликовано: запуск не должен падать из-за сети.
    }
  }
}

function initialize() {
  for (const name of Object.keys(COMPONENTS)) cleanupStaleDownloads(name);
  if (process.env.HDAB_DISABLE_COMPONENT_UPDATES === '1') {
    publishState();
    return;
  }

  // Каждый запуск проверяет компоненты сразу: yt-dlp, затем FFmpeg.
  // Повторных проверок по расписанию здесь нет.
  const startupTimer = setTimeout(() => {
    timers.delete('startup');
    void runStartupChecks();
  }, 0);
  if (typeof startupTimer.unref === 'function') startupTimer.unref();
  timers.set('startup', startupTimer);
  publishState();
}

async function abortActiveOperations() {
  for (const [, timer] of timers) clearTimeout(timer);
  timers.clear();
  for (const request of activeRequests) request.destroy(new Error('Application is closing.'));
  for (const child of activeProcesses) {
    try { child.kill('SIGKILL'); } catch {}
  }
  // Скачивание само удалит свою временную папку после отмены, но не должно
  // подвесить выход. Ждём не больше трёх секунд.
  if (!activeOperations.size) return true;
  await Promise.race([
    Promise.allSettled([...activeOperations]),
    new Promise(resolve => setTimeout(resolve, 3_000))
  ]);
  return true;
}

module.exports = {
  setMainWindow,
  setShutdownGuard,
  initialize,
  checkAll,
  getState,
  abortActiveOperations,
  getComponentExecutable,
  resolveActiveComponentSync,
  executableVersionSafe,
  compareVersions,
  updateErrorCodeForError,
  parseYtDlpReleaseTag,
  parseSha512Sums,
  parseChecksumFile,
  parseVersionFromExecutable,
  isSafeComponentRelativePath,
  parseFfmpegReleaseAsset,
  parseFfmpegReleaseVersionFromAssetName,
  isTrustedFfmpegAssetUrl,
  parseFfmpegReleaseAssets,
  buildVersionDirectoryName
};