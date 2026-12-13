/**
 * Домен загрузки видео через yt-dlp.
 *
 * Пути к yt-dlp и ffmpeg выбирает domains/component-updates.js: сначала
 * обновлённые копии в %APPDATA%/hdab/components, затем встроенные в приложение.
 * Домен запускает загрузку в папку Загрузок пользователя, разбирает прогресс
 * и стримит его в окно. Склейка видео и аудио идёт тем же ffmpeg.
 *
 * Закрытие приложения во время загрузки гасит дерево процессов и удаляет
 * недокачанные файлы: Windows не убивает дочерний процесс вместе с родителем,
 * поэтому без явной остановки yt-dlp продолжал бы качать в фоне.
 */

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { getComponentExecutable } = require('./component-updates.js');
const { isPathInside } = require('./paths.js');

// --- Инъекции из main-процесса ---
let mainWindow = null;
function setMainWindow(window) { mainWindow = window; }

// Живые загрузки: процесс и файлы, которые yt-dlp уже создал в Загрузках.
const activeDownloadProcesses = new Map();
// Столько ждём закрытия дерева процессов, прежде чем сдаться.
const YT_DLP_STOP_WAIT_MS = 5_000;
// Зависшая загрузка: если yt-dlp не выдаёт никакого вывода (stdout/stderr)
// дольше этого интервала, считаем его зависшим и гасим дерево процессов.
// Ноль отключает проверку. Setter нужен тестам, чтобы не ждать минуты.
const YT_DLP_DEFAULT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
let ytDlpStallTimeoutMs = YT_DLP_DEFAULT_STALL_TIMEOUT_MS;
function setYtDlpStallTimeout(ms) {
  ytDlpStallTimeoutMs = Math.max(0, Number(ms) || 0);
}

// Отмена и зависание — не «yt-dlp завершился с кодом»: у ошибки есть код,
// по которому main и renderer показывают особый статус вместо ошибки.
function downloadCancelledError() {
  const error = new Error('Загрузка отменена пользователем.');
  error.code = 'downloadCancelled';
  return error;
}
function downloadStalledError() {
  const error = new Error('yt-dlp перестал отвечать: загрузка остановлена.');
  error.code = 'downloadStalled';
  return error;
}

// Разбор строк прогресса yt-dlp: "[download]  42.0% of ~125.00MiB at  8.10MiB/s
// ETA 00:15" и первой строки с назначением файла.
function parseProgressLine(line) {
  const percent = /^\[download\]\s+([\d.]+)%/.exec(line);
  if (percent) {
    const size = /\bof\s+~?([\d.]+\s*[KMGT]?i?B)/.exec(line);
    const speed = /\bat\s+([\d.]+\s*[KMGT]?i?B\/s)/.exec(line);
    const eta = /\bETA\s+(\d+:\d+(?::\d+)?)/.exec(line);
    return {
      percent: Number(percent[1]),
      size: size ? size[1] : '',
      speed: speed ? speed[1] : '',
      eta: eta ? eta[1] : ''
    };
  }
  const destination = /^\[download\]\s+Destination:\s+(.+)$/.exec(line);
  if (destination) return { destination: destination[1].trim() };
  // Уже скачанный файл yt-dlp не открывает заново: он печатает путь в этой
  // строке вместо Destination. Без её разбора итоговый путь оставался бы
  // неизвестным и подменялся шаблоном с %(title).
  const alreadyDownloaded = /^\[download\]\s+(.+?)\s+has already been downloaded$/.exec(line);
  if (alreadyDownloaded) return { destination: alreadyDownloaded[1].trim() };
  const merger = /^\[Merger\]\s+Merging formats into\s+"(.+)"$/.exec(line);
  if (merger) return { merging: merger[1] };
  return null;
}

// stdout/stderr приходят кусками произвольного размера: Destination, Merger
// или строка прогресса может оказаться разорвана между двумя чанками. Буфер
// держит недописанный хвост до следующего чанка (или до flush на close).
function createLineReader(onLine) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (line.trim()) onLine(line);
      }
    },
    flush() {
      if (!buffer) return;
      const line = buffer;
      buffer = '';
      if (line.trim()) onLine(line);
    }
  };
}

function emit(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Канал литералом: так же, как files:import-progress в медиа-домене, —
  // контрактный тест ищет эмиттер по имени в send(...).
  mainWindow.webContents.send('ytdlp:progress', payload);
}

/**
 * Скачивает видео по ссылке в папку Загрузок. Возвращает путь к файлу.
 * Прогресс и завершение уходят в окно каналом ytdlp:progress.
 */
async function downloadVideo(rawUrl, options = {}) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Вставьте ссылку на видео (http или https).');
  }

  const executable = getComponentExecutable('ytDlp');
  const downloadsDirectory = app.getPath('downloads');
  const ffmpegLocation = getComponentExecutable('ffmpeg', { optional: true });
  const outputTemplate = options.outputTemplate
    || path.join(downloadsDirectory, '%(title).150s [%(id)s].%(ext)s');

  const args = [
    '-f', 'bestvideo*+bestaudio/best',
    '--merge-output-format', 'mp4',
    '-o', outputTemplate,
    '--newline',
    '--no-playlist',
    '--no-part',
    // Вывод в UTF-8: без этого yt-dlp на Windows с piped-stdout вырезает
    // из строк Destination/Merger все не-ASCII символы (кириллицу в названии),
    // и отслеженный путь указывает на несуществующий файл — очистка при
    // отмене молча ничего не удаляет.
    '--encoding', 'utf-8'
  ];
  if (ffmpegLocation) args.push('--ffmpeg-location', ffmpegLocation);
  args.push(url);

  emit({ phase: 'started', url });

  let lastPercent = -1;
  let destination = '';
  let mergedFile = '';
  // Файлы этой загрузки: их удалит stopActiveYtDlpProcesses, если приложение
  // закроется до завершения.
  const createdFiles = new Set();
  let child = null;
  let stallTimer = null;
  const entry = { files: createdFiles, cancelled: false, stalled: false };
  try {
    const result = await new Promise((resolve, reject) => {
      child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      activeDownloadProcesses.set(child, entry);
      // Диагностика в терминале: видно, что загрузка зарегистрирована и
      // под каким pid живёт yt-dlp.
      console.log('[hdab] yt-dlp download started, pid =', child.pid);
      let stderr = '';
      const handleLine = line => {
        const parsed = parseProgressLine(line);
        if (!parsed) return;
        if (parsed.destination) {
          destination = parsed.destination;
          createdFiles.add(parsed.destination);
        }
        if (parsed.merging) {
          mergedFile = parsed.merging;
          // yt-dlp может выдать имя относительно cwd: складываем с каталогом
          // Destination, тот же путь вычисляется для итогового файла.
          createdFiles.add(path.isAbsolute(mergedFile)
            ? mergedFile
            : path.join(path.dirname(destination) || downloadsDirectory, mergedFile));
          emit({ phase: 'merging', file: parsed.merging });
        }
        if (parsed.percent === undefined) return;
        if (parsed.percent === lastPercent) return;
        lastPercent = parsed.percent;
        emit({ phase: 'progress', percent: parsed.percent, ...parsed, url });
      };
      // Таймер зависания перезапускается на любом выводе процесса: молчит
      // yt-dlp дольше отведённого интервала — считаем зависшим.
      const touchStallTimer = () => {
        if (!ytDlpStallTimeoutMs) return;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          entry.stalled = true;
          terminateYtDlpProcess(child);
        }, ytDlpStallTimeoutMs);
      };
      touchStallTimer();
      const stdoutLines = createLineReader(handleLine);
      const stderrLines = createLineReader(handleLine);
      child.stdout.on('data', chunk => { touchStallTimer(); stdoutLines.push(chunk); });
      child.stderr.on('data', chunk => {
        touchStallTimer();
        stderr += chunk;
        stderrLines.push(chunk);
      });
      child.once('error', error => reject(error));
      child.once('close', code => {
        clearTimeout(stallTimer);
        // Последняя строка без перевода строки иначе потерялась бы.
        stdoutLines.flush();
        stderrLines.flush();
        if (entry.cancelled) {
          reject(downloadCancelledError());
        } else if (entry.stalled) {
          // Зависшая загрузка не оставляет мусора в Загрузках.
          for (const file of entry.files) removePartialDownload(file);
          reject(downloadStalledError());
        } else if (code === 0) {
          // Итоговый файл — результат склейки, если она была. yt-dlp в строке
          // Merger может дать как полный путь, так и имя относительно cwd.
          const finalFile = mergedFile
            ? (path.isAbsolute(mergedFile) ? mergedFile : path.join(path.dirname(destination) || downloadsDirectory, mergedFile))
            : destination;
          resolve(finalFile);
        } else {
          reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `yt-dlp завершился с кодом ${code}.`));
        }
      });
    });
    emit({ phase: 'finished', url, file: result });
    return { ok: true, file: result };
  } catch (error) {
    emit({ phase: 'error', url, message: error.message || String(error) });
    throw error;
  } finally {
    clearTimeout(stallTimer);
    // Диагностика: реестр живых загрузок после выхода из downloadVideo.
    console.log('[hdab] downloadVideo exited, tracked =', activeDownloadProcesses.size);
    if (child) activeDownloadProcesses.delete(child);
  }
}

/**
 * Отмена пользователем: гасит деревья активных загрузок и удаляет
 * недокачанные файлы — те же правила, что и при закрытии приложения.
 * Загрузки, завершившиеся сами, не трогает. Возвращает
 * { ok: true, cancelled } — число действительно отменённых загрузок.
 */
async function cancelActiveYtDlpDownloads() {
  const entries = [...activeDownloadProcesses.entries()];
  console.log('[hdab] cancel requested, tracked downloads =', entries.length);
  if (!entries.length) return { ok: true, cancelled: 0 };
  activeDownloadProcesses.clear();
  let cancelled = 0;
  const exitOutcomes = await Promise.all(entries.map(([child, entry]) => new Promise(resolve => {
    entry.cancelled = true;
    // Процесс уже завершился сам: отменять нечего, файл может быть цел.
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ child, entry, exitCode: child.exitCode, timedOut: false });
      return;
    }
    cancelled++;
    const timer = setTimeout(() => resolve({ child, entry, timedOut: true }), YT_DLP_STOP_WAIT_MS);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve({ child, entry, exitCode: code, timedOut: false });
    });
    terminateYtDlpProcess(child);
  })));
  console.log('[hdab] cancel outcomes:', exitOutcomes.map(o => `exitCode=${o.exitCode} timedOut=${o.timedOut}`).join(', '));
  const downloadsDirectory = app.getPath('downloads');
  // Префиксы загрузок, которые не успели погасить: их файлы продолжает
  // писать живой процесс, удаление по названию для них запрещено.
  const protectedPrefixes = new Set();
  for (const outcome of exitOutcomes) {
    if (!outcome.timedOut) continue;
    const prefix = titlePrefixOf(outcome.entry.files);
    if (prefix) protectedPrefixes.add(prefix);
  }
  // Удаляем частичные файлы только у погасенных загрузок: процесс, успевший
  // завершиться успехом в ту же секунду, оставил целый файл.
  for (const { entry, exitCode, timedOut } of exitOutcomes) {
    // После тайм-аута kill() не сработал: процесс продолжает качать файл,
    // удалять его нельзя — пользователь получит битый файл вместо
    // растущего. Те же правила, что у stopActiveYtDlpProcesses.
    if (timedOut) continue;
    if (exitCode === 0) continue;
    for (const file of entry.files) removePartialDownload(file);
    // Удаление по названию видео: все файлы Загрузок, чьё имя (без
    // расширения) начинается с названия этой загрузки, исчезают — в том
    // числе уже докачанные форматы и файлы, не отслеженные по Destination.
    const prefix = titlePrefixOf(entry.files);
    if (prefix && !protectedPrefixes.has(prefix)) {
      const removed = await removeFilesByPrefixWithRetry(downloadsDirectory, prefix);
      console.log('[hdab] cancel: удалено файлов по названию', JSON.stringify(prefix), '=', removed);
    }
  }
  return { ok: true, cancelled };
}

// Гасит дерево процессов. Это критично по двум причинам: при склейке yt-dlp
// порождает свой ffmpeg, а официальный yt-dlp.exe собран PyInstaller
// one-file — bootloader (тот самый процесс, которого спавнит Node) порождает
// настоящий рабочий процесс. Обычный child.kill() убивает только bootloader:
// рабочий становится сиротой, продолжает качать и держит stdout открытым —
// события exit/close не приходят никогда, и UI зависает на «Downloading».
// Поэтому на Windows сначала убиваем всё дерево taskkill /T, пока родитель
// ещё жив (после child.kill дерево уже не найти), а child.kill оставляем
// только как резерв, если taskkill не запустился.
function terminateYtDlpProcess(child) {
  const fallback = () => { try { child.kill('SIGKILL'); } catch {} };
  if (process.platform !== 'win32' || !child.pid) {
    fallback();
    return;
  }
  let killer;
  try {
    killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  } catch {
    fallback();
    return;
  }
  killer.once('error', () => { fallback(); killer.unref(); });
  killer.once('exit', code => {
    // taskkill не справился (например, отказ в доступе) — гасим родителя сами.
    // При успехе родитель уже мёртв, резерв просто ничего не сделает.
    if (code !== 0) fallback();
    killer.unref();
  });
}

// Общий префикс двух строк: сколько символов совпадает с начала.
function sharedStringPrefix(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return a.slice(0, i);
}

// Префикс удаления по названию видео. Все файлы одной загрузки yt-dlp в
// Загрузках начинаются с названия: шаблон вывода — "%(title).150s [%(id)s].%(ext)s",
// промежуточные форматы дополняют имя суффиксом ".fXXX". Общая часть имён
// отслеженных файлов без расширения — это и есть начало названия видео.
// Пустая строка означает «префикс вычислить не удалось».
function titlePrefixOf(filePaths) {
  let prefix = null;
  for (const filePath of filePaths || []) {
    const base = path.basename(String(filePath || ''));
    if (!base) continue;
    // Из имени отрезаем расширение и хвостовые точечные сегменты формата
    // («.f137»): шаблон вывода "% … [%(id)s].%(ext)s" всегда заканчивается
    // названию на " [id]", поэтому сегменты после него — только суффиксы
    // формата. Без этого префикс единственного отслеженного файла включал бы
    // суффикс («… [id].f137») и не совпал бы с файлами того же видео.
    const stem = base.replace(/\.[^.]+$/, '').replace(/(?:\.[A-Za-z0-9_-]+)+$/, '');
    prefix = prefix === null ? stem : sharedStringPrefix(prefix, stem);
  }
  if (!prefix) return '';
  // Хвостовая точка/пробел появляется, когда имена расходятся на суффиксе
  // формата («… [id].f137» и «… [id].f251» имеют общий префикс до точки).
  return prefix.replace(/[.\s]+$/, '');
}

// Имена ФАЙЛОВ в каталоге, начинающиеся с префикса (по названию, без учёта
// расширения). Слишком короткий префикс (< 4 символов) опасен: он мог бы
// совпасть с чужими файлами — не трогаем такие.
function filesByPrefix(directory, prefix) {
  if (!prefix || prefix.length < 4) return [];
  let names;
  try {
    names = fs.readdirSync(directory).filter(name => name.startsWith(prefix));
  } catch {
    return [];
  }
  return names.filter(name => {
    try {
      return fs.statSync(path.join(directory, name)).isFile();
    } catch {
      return false;
    }
  });
}

// Удаляет в каталоге все ФАЙЛЫ, чьё имя начинается с префикса — по названию,
// без учёта расширения. Так при отмене исчезают и уже докачанные файлы,
// и файлы с неожиданным расширением, и temporaries, которые программа не
// успела отслеживать по строкам Destination.
function removeFilesByPrefix(directory, prefix) {
  let removed = 0;
  for (const name of filesByPrefix(directory, prefix)) {
    try {
      fs.rmSync(path.join(directory, name), { force: true });
      removed += 1;
    } catch { /* файл занят: удалит повторная попытка */ }
  }
  return removed;
}

// Windows отпускает дескрипторы не мгновенно после taskkill, а yt-dlp может
// создать файл в последние миллисекунды перед kill — одна попытка удаления
// иногда проигрывает гонку. Повторяем с паузой, пока совпадения не исчезнут.
async function removeFilesByPrefixWithRetry(directory, prefix) {
  let removed = 0;
  for (const delay of [0, 150, 400, 1000, 2000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    removed += removeFilesByPrefix(directory, prefix);
    const remaining = filesByPrefix(directory, prefix);
    if (!remaining.length) return removed;
    if (delay === 2000) {
      console.warn('Could not remove files of the cancelled download:', JSON.stringify(remaining));
    }
  }
  return removed;
}

// Удаляет недокачанные файлы. Пути приходят из вывода yt-dlp, но шаблон
// задаём мы: барьер isPathInside не даёт удалить что-либо вне Загрузок.
function removePartialDownload(filePath) {
  try {
    if (!isPathInside(app.getPath('downloads'), filePath)) {
      console.warn('Refusing to delete a downloaded file outside the Downloads directory:', filePath);
      return;
    }
    // Соседние временные файлы ytdlp (.part/.ytdl) копий не оставляют.
    fs.rmSync(filePath, { force: true });
    fs.rmSync(`${filePath}.part`, { force: true });
    fs.rmSync(`${filePath}.ytdl`, { force: true });
  } catch (error) {
    console.warn('Could not remove the partial download:', filePath, error.message || error);
  }
}

/**
 * Останавливает активные загрузки при закрытии приложения: убивает деревья
 * процессов и удаляет недокачанные файлы. Завершившиеся сами процессы не
 * трогает — их файлы целые. Возвращает false, если какой-то процесс не закрылся
 * за отведённое время. Даже при тайм-ауте зарегистрированные частичные
 * файлы удаляются безопасным барьером папки Загрузок.
 */
async function stopActiveYtDlpProcesses() {
  const entries = [...activeDownloadProcesses.entries()];
  activeDownloadProcesses.clear();
  if (!entries.length) return true;

  const outcomes = await Promise.all(entries.map(([child, entry]) => new Promise(resolve => {
    // Свой код выхода означает, что загрузка завершилась сама: файл целый,
    // и остановка засчитана — процесс уже не жив.
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ entry, timedOut: false, deleteFiles: false });
      return;
    }
    const timer = setTimeout(() => resolve({ entry, timedOut: true, deleteFiles: true }), YT_DLP_STOP_WAIT_MS);
    child.once('exit', code => {
      clearTimeout(timer);
      // Успешный код на выходе — загрузка завершилась в ту же секунду: удалять нельзя.
      resolve({ entry, timedOut: false, deleteFiles: code !== 0 });
    });
    terminateYtDlpProcess(child);
  })));

  const downloadsDirectory = app.getPath('downloads');
  const protectedPrefixes = new Set();
  for (const outcome of outcomes) {
    if (!outcome.timedOut) continue;
    const prefix = titlePrefixOf(outcome.entry.files);
    if (prefix) protectedPrefixes.add(prefix);
  }
  for (const { entry, deleteFiles } of outcomes) {
    if (!deleteFiles) continue;
    for (const file of entry.files) removePartialDownload(file);
    // Те же правила, что при отмене: удаление по названию видео.
    const prefix = titlePrefixOf(entry.files);
    if (prefix && !protectedPrefixes.has(prefix)) {
      await removeFilesByPrefixWithRetry(downloadsDirectory, prefix);
    }
  }
  return outcomes.every(outcome => !outcome.timedOut);
}

module.exports = {
  setMainWindow,
  downloadVideo,
  parseProgressLine,
  stopActiveYtDlpProcesses,
  cancelActiveYtDlpDownloads,
  setYtDlpStallTimeout
};