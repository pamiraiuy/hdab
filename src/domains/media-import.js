/**
 * Домен медиа-импорта.
 *
 * Извлечение аудио из видео через FFmpeg и импорт файлов в библиотеку:
 * проверка путей и размеров, прогресс в окно, дедупликация и откат
 *managed-файлов при ошибке записи. Процессы FFmpeg живут здесь же,
 * чтобы завершение приложения могло их остановить. Путь к FFmpeg выбирает
 * domains/component-updates.js: обновлённый в профиле либо встроенный.
 */

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const {
  getLibraryAudioDirectory,
  playlistExists,
  persistImportedPlaylistTracks,
  safeRemoveManagedLibraryFile
} = require('./settings.js');
const { getComponentExecutable } = require('./component-updates.js');

// --- Инъекции из main-процесса ---
let shutdownGuard = () => false;
let mainWindow = null;
function setShutdownGuard(guard) { shutdownGuard = guard; }
function setMainWindow(window) { mainWindow = window; }

// --- Состояние ---
const activeFfmpegProcesses = new Map();
const FFMPEG_STOP_WAIT_MS = 5_000;

const MAX_MEDIA_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_EXTRACTED_AUDIO_BYTES = 1024 * 1024 * 1024;
const MAX_FFMPEG_RUNTIME_MS = 10 * 60 * 1000;
const VIDEO_CONTAINER_EXTENSIONS = new Set(['.mp4', '.webm']);
const AUDIO_IMPORT_EXTENSIONS = ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'mp4', 'webm'];

function terminateFfmpegProcess(child) {
  try { child.kill('SIGKILL'); } catch {}
  if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      const timer = setTimeout(() => { try { killer.kill(); } catch {} }, FFMPEG_STOP_WAIT_MS);
      killer.once('error', () => clearTimeout(timer));
      killer.once('close', () => clearTimeout(timer));
      killer.unref();
    } catch {}
  }
}

function getFfmpegExecutable() {
  try {
    return getComponentExecutable('ffmpeg');
  } catch {
    // Сообщение остаётся обычной строкой: перевод сопоставляется по тексту.
    throw new Error('Не найден FFmpeg. Проверьте папку %APPDATA%/hdab/components/ffmpeg и повторите импорт.');
  }
}

async function copyAudioIntoLibrary(sourcePath) {
  const outputDirectory = getLibraryAudioDirectory();
  await fs.promises.mkdir(outputDirectory, { recursive: true });
  if (shutdownGuard()) throw new Error('Приложение закрывается.');

  const extension = path.extname(sourcePath).toLowerCase();
  const outputPath = path.join(outputDirectory, `audio-${randomBytes(12).toString('hex')}${extension}`);
  await fs.promises.copyFile(sourcePath, outputPath, fs.constants.COPYFILE_EXCL);
  return outputPath;
}

async function extractAudioFromVideo(sourcePath) {
  const ffmpegPath = getFfmpegExecutable();
  const outputDirectory = getLibraryAudioDirectory();
  await fs.promises.mkdir(outputDirectory, { recursive: true });
  if (shutdownGuard()) throw new Error('Приложение закрывается.');

  const outputPath = path.join(outputDirectory, `audio-${randomBytes(12).toString('hex')}.flac`);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-i', sourcePath,
    '-map', '0:a:0',
    '-vn', '-sn', '-dn',
    '-map_metadata', '0', '-map_chapters', '-1',
    '-c:a', 'flac', '-compression_level', '5',
    '-ar', '48000', '-ac', '2',
    '-fs', String(MAX_EXTRACTED_AUDIO_BYTES + 1),
    outputPath
  ];

  let processClosed = true;
  let discardOutput = false;
  const removeOutput = () => fs.promises.rm(outputPath, { force: true }).catch(() => {});
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe']
      });
      processClosed = false;
      let resolveClosed;
      const closed = new Promise(resolve => { resolveClosed = resolve; });
      activeFfmpegProcesses.set(child, {
        closed,
        stop: () => {
          discardOutput = true;
          finish(new Error('Обработка видео остановлена при завершении приложения.'));
          terminateFfmpegProcess(child);
        }
      });
      let stderr = '';
      let settled = false;
      let timeoutError = null;
      let killGraceTimer = null;
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (killGraceTimer) clearTimeout(killGraceTimer);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        timeoutError = new Error('Превышено время обработки видео (10 минут).');
        timeoutError.userFacing = true;
        discardOutput = true;
        terminateFfmpegProcess(child);
        // Reject after a bounded wait, but retain ownership of the output until close.
        killGraceTimer = setTimeout(() => finish(timeoutError), FFMPEG_STOP_WAIT_MS);
      }, MAX_FFMPEG_RUNTIME_MS);

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', chunk => {
        if (stderr.length < 12_000) stderr += chunk.slice(0, 12_000 - stderr.length);
      });
      child.once('error', error => {
        discardOutput = true;
        finish(timeoutError || error);
        terminateFfmpegProcess(child);
      });
      child.once('close', async code => {
        processClosed = true;
        if (discardOutput || timeoutError || code !== 0) await removeOutput();
        activeFfmpegProcesses.delete(child);
        resolveClosed();
        if (timeoutError) {
          finish(timeoutError);
        } else if (code === 0) {
          finish();
        } else {
          finish(new Error(stderr.trim() || `FFmpeg завершился с кодом ${code}.`));
        }
      });
    });

    const outputStat = await fs.promises.stat(outputPath);
    if (!outputStat.isFile() || outputStat.size === 0) {
      const emptyOutput = new Error('FFmpeg не создал аудиофайл.');
      emptyOutput.userFacing = true;
      throw emptyOutput;
    }
    if (outputStat.size >= MAX_EXTRACTED_AUDIO_BYTES) {
      const tooLarge = new Error('Извлечённое аудио превышает ограничение 1 ГБ.');
      tooLarge.userFacing = true;
      throw tooLarge;
    }
    return outputPath;
  } catch (error) {
    discardOutput = true;
    if (processClosed) await removeOutput();
    if (error?.userFacing) throw error;
    const details = String(error?.message || error);
    if (/matches no streams|does not contain any stream|no audio/i.test(details)) {
      const noTrack = new Error('В файле не найдена аудиодорожка.');
      noTrack.userFacing = true;
      throw noTrack;
    }
    throw new Error(`Не удалось извлечь аудио: ${details}`, { cause: error });
  }
}

async function stopActiveFfmpegProcesses() {
  const processes = [...activeFfmpegProcesses.values()];
  if (processes.length === 0) return true;
  for (const entry of processes) entry.stop();
  let timer;
  try {
    return await Promise.race([
      Promise.all(processes.map(entry => entry.closed)).then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), FFMPEG_STOP_WAIT_MS); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}


const ALLOWED_IMPORT_EXTENSIONS = new Set(
  AUDIO_IMPORT_EXTENSIONS.map(extension => `.${extension.toLowerCase()}`)
);
const MAX_IMPORT_FILES_PER_BATCH = 100;

async function processMediaImportPaths(inputPaths) {
  const files = [];
  const errors = [];
  const paths = Array.isArray(inputPaths) ? inputPaths : [];
  const batch = paths.slice(0, MAX_IMPORT_FILES_PER_BATCH);

  if (paths.length > MAX_IMPORT_FILES_PER_BATCH) {
    errors.push(`За один раз можно импортировать не более ${MAX_IMPORT_FILES_PER_BATCH} файлов. Обработаны первые ${MAX_IMPORT_FILES_PER_BATCH}.`);
  }

  for (let index = 0; index < batch.length; index += 1) {
    const candidatePath = batch[index];
    if (typeof candidatePath !== 'string' || !candidatePath.trim() || !path.isAbsolute(candidatePath)) {
      errors.push(`Файл ${index + 1}: некорректный путь.`);
      continue;
    }

    const filePath = path.normalize(candidatePath);
    const extension = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);

    if (!ALLOWED_IMPORT_EXTENSIONS.has(extension)) {
      errors.push(`${fileName}: неподдерживаемый формат. Можно импортировать MP3, WAV, FLAC, OGG, M4A, AAC, MP4 и WebM.`);
      continue;
    }

    let fileStat;
    try {
      fileStat = await fs.promises.stat(filePath);
    } catch {
      errors.push(`${fileName}: файл недоступен или был перемещён.`);
      continue;
    }
    if (!fileStat.isFile()) {
      errors.push(`${fileName}: можно добавлять только файлы, не папки.`);
      continue;
    }
    if (fileStat.size <= 0 || fileStat.size > MAX_MEDIA_FILE_BYTES) {
      errors.push(`${fileName}: размер файла должен быть от 1 байта до 2 ГБ.`);
      continue;
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('files:import-progress', {
        current: index + 1,
        total: batch.length,
        name: fileName
      });
    }

    if (VIDEO_CONTAINER_EXTENSIONS.has(extension)) {
      try {
        const extractedPath = await extractAudioFromVideo(filePath);
        files.push({
          path: extractedPath,
          sourcePath: filePath,
          name: `${path.parse(filePath).name}.flac`,
          extractedFromVideo: true,
          managedFile: true
        });
      } catch (error) {
        errors.push(`${fileName}: ${error.message}`);
      }
    } else {
      try {
        const copiedPath = await copyAudioIntoLibrary(filePath);
        files.push({
          path: copiedPath,
          sourcePath: filePath,
          name: fileName,
          extractedFromVideo: false,
          managedFile: true
        });
      } catch (error) {
        errors.push(`${fileName}: Не удалось скопировать файл в библиотеку: ${error.message}`);
      }
    }
  }

  return { files, errors };
}

// Импорт в библиотеку конкретного плейлиста: каждый плейлист самостоятелен,
// поэтому один и тот же файл может лежать в разных плейлистах. Плейлист
// проверяется до FFmpeg: чужой id не должен стоить минуты обработки видео.
async function importAndPersistMediaPaths(filePaths, playlistId) {
  if (!playlistExists(playlistId)) {
    return { files: [], errors: ['Плейлист не найден.'] };
  }
  const result = await processMediaImportPaths(filePaths);
  if (!result.files.length) return result;
  try {
    const persisted = await persistImportedPlaylistTracks(playlistId, result.files);
    result.files = persisted.tracks;
    if (persisted.duplicates.length) {
      result.errors.push(`Уже есть в плейлисте: ${persisted.duplicates.join(', ')}`);
    }
  } catch (error) {
    for (const file of result.files) {
      if (file.managedFile) await safeRemoveManagedLibraryFile(file.path).catch(() => {});
    }
    result.errors.push(`Не удалось сохранить импортированные треки в библиотеке: ${error.message}`);
    result.files = [];
  }
  return result;
}


// --- Экспорт ---
module.exports = {
  setShutdownGuard,
  setMainWindow,
  AUDIO_IMPORT_EXTENSIONS,
  importAndPersistMediaPaths,
  stopActiveFfmpegProcesses
};
