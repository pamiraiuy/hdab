/**
 * Процессный и сетевой слой домена обновлений внешних компонентов.
 *
 * runProcess запускает внешние бинарники (проверка версии, распаковка 7-Zip),
 * а сетевые helpers (requestOnce/followRedirects/readText/downloadFileTo)
 * нарезаны в отдельный слайд этого файла: test-update-network.cjs исполняет
 * его в vm с фейковым https. Слайд ниже маркера не должен ссылаться на
 * символы этого модуля, кроме активных множеств, User-Agent и guard-завершения.
 */

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { activeRequests, activeProcesses, shutdownStarted, COMPONENTS } = require('./updates-state.js');
const { parseYtDlpVersionOutput, parseFfmpegVersionOutput, compareVersions } = require('./updates-versioning.js');

const USER_AGENT = 'Hjvfy Discord Audio Bot (+https://github.com/neymirai/hdab)';

// --- Process helpers ---

function runProcess(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = callback => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      activeProcesses.delete(child);
      callback();
    };
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['ignore', options.captureOutput ? 'pipe' : 'ignore', options.captureOutput ? 'pipe' : 'ignore']
    });
    activeProcesses.add(child);
    let stdout = '';
    let stderr = '';
    if (options.captureOutput && child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
    }
    if (options.captureOutput && child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr += chunk; });
    }
    const timeout = setTimeout(() => {
      finish(() => {
        try { child.kill('SIGKILL'); } catch {}
        const error = new Error('Process timeout.');
        error.code = options.timeoutCode || options.errorCode || 'updatesErrorVersion';
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      });
    }, options.timeoutMs || 30_000);
    child.once('error', error => finish(() => {
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    }));
    child.once('close', code => finish(() => {
      if (code === 0) resolve({ code, stdout, stderr });
      else {
        const error = new Error(`Process exited with code ${code}.`);
        error.code = options.errorCode || 'updatesErrorVersion';
        error.exitCode = code;
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      }
    }));
  });
}

async function executableVersionSafe(name, executablePath) {
  if (!executablePath || !fs.existsSync(executablePath)) {
    const error = new Error(`Component ${COMPONENTS[name].id} executable is missing.`);
    error.code = 'updatesErrorVersion';
    throw error;
  }
  if (name === 'ytDlp') {
    const result = await runProcess(executablePath, ['--version'], { captureOutput: true, timeoutMs: 10_000 });
    const version = parseYtDlpVersionOutput(result.stdout);
    if (!version) {
      const error = new Error(`Component ${COMPONENTS[name].id} did not print a recognizable version.`);
      error.code = 'updatesErrorVersion';
      error.stdout = result.stdout;
      error.stderr = result.stderr;
      throw error;
    }
    return version;
  }
  const result = await runProcess(executablePath, ['-version'], { captureOutput: true, timeoutMs: 15_000 });
  const output = `${result.stdout}\n${result.stderr}`;
  const version = parseFfmpegVersionOutput(output);
  if (!version) {
    const error = new Error(`Component ${COMPONENTS[name].id} did not print a recognizable version.`);
    error.code = 'updatesErrorVersion';
    error.stdout = result.stdout;
    error.stderr = result.stderr;
    throw error;
  }
  return version;
}

async function verifyExecutableVersion(name, executablePath, expectedVersion) {
  const version = await executableVersionSafe(name, executablePath);
  if (!version) {
    const error = new Error(`Component ${COMPONENTS[name].id} returned an unknown version.`);
    error.code = 'updatesErrorVersion';
    throw error;
  }
  if (expectedVersion && compareVersions(version, expectedVersion) !== 0) {
    const error = new Error(`Component ${COMPONENTS[name].id} version mismatch: expected ${expectedVersion}, got ${version}.`);
    error.code = 'updatesErrorVersion';
    throw error;
  }
}

function resolveSevenZipExecutable() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'bin', '7za.exe');
  try {
    const { path7za } = require('7zip-bin');
    return path7za;
  } catch {
    return null;
  }
}

// --- Network helpers ---

// 429/502/503/504 — временные ответы источника, их имеет смысл повторить.
const RETRYABLE_UPDATE_STATUS = new Set([429, 502, 503, 504]);
const UPDATE_RETRY_ATTEMPTS = 2;
const UPDATE_RETRY_BASE_DELAY_MS = 2_000;
// Ограничение важно: Retry-After иногда просит ждать десять минут, а проверка
// обновлений не должна подвешивать интерфейс на всё это время.
const UPDATE_RETRY_MAX_DELAY_MS = 8_000;

// Retry-After приходит либо секундами, либо HTTP-датой. Возвращаем задержку в
// миллисекундах; непонятное значение просто игнорируется.
function parseRetryAfterMs(headers) {
  const raw = headers?.['retry-after'];
  if (raw == null) return 0;
  const text = String(raw).trim();
  if (!text) return 0;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function requestOnce(url, options = {}) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error('Invalid update URL.'));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Only HTTPS update endpoints are allowed.'));
      return;
    }
    const request = https.request(url, {
      method: options.method || 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: options.accept || (parsedUrl.hostname === 'api.github.com' ? 'application/vnd.github+json' : '*/*')
      }
    }, response => {
      activeRequests.add(request);
      response.once('close', () => activeRequests.delete(request));
      // На редиректе и не-200 поток лишь resume() и бросается ошибка, не дочитывая
      // тело: обрыв сокета после этого дал бы unhandled 'error' (uncaughtException).
      response.once('error', () => { try { request.destroy(); } catch {} });
      resolve({ finalUrl: url, statusCode: response.statusCode, headers: response.headers, response });
    });
    activeRequests.add(request);
    request.on('error', error => {
      activeRequests.delete(request);
      reject(error);
    });
    request.setTimeout(options.timeoutMs || 30_000, () => {
      const error = new Error('Update request timed out.');
      error.code = 'updatesNetworkFailed';
      request.destroy(error);
    });
    request.end();
  });
}

async function followRedirects(url, options = {}, redirectCount = 0) {
  if (redirectCount > 6) {
    const error = new Error('Too many redirects while updating components.');
    error.code = 'updatesNetworkFailed';
    throw error;
  }
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:') {
    const error = new Error('Only HTTPS update endpoints are allowed.');
    error.code = 'updatesNetworkFailed';
    throw error;
  }
  if (options.allowedHosts && !options.allowedHosts.has(parsedUrl.hostname.toLowerCase())) {
    const error = new Error('Update URL host is not trusted.');
    error.code = 'updatesNetworkFailed';
    throw error;
  }
  const result = await requestOnce(url, options);
  if (result.statusCode >= 300 && result.statusCode < 400 && result.headers.location) {
    result.response.resume();
    const nextUrl = new URL(result.headers.location, result.finalUrl).toString();
    return followRedirects(nextUrl, options, redirectCount + 1);
  }
  if (result.statusCode !== 200) {
    result.response.resume();
    const retryable = RETRYABLE_UPDATE_STATUS.has(result.statusCode);
    const error = new Error(`HTTP ${result.statusCode} while updating components.`);
    // Перегруженный источник — не «сеть недоступна»: пользователю нужно
    // понятное «попробуйте позже», а не совет проверять подключение.
    error.code = retryable ? 'updatesSourceBusy' : 'updatesNetworkFailed';
    error.statusCode = result.statusCode;
    const retryAfterMs = parseRetryAfterMs(result.headers);
    if (retryAfterMs > 0) error.retryAfterMs = retryAfterMs;
    throw error;
  }
  return result;
}

async function readText(url, options = {}) {
  let result;
  for (let attempt = 0; ; attempt += 1) {
    if (shutdownStarted()) {
      const error = new Error('Application is closing.');
      error.code = 'applicationClosing';
      throw error;
    }
    try {
      result = await followRedirects(url, { ...options, method: options.method || 'GET' });
      break;
    } catch (error) {
      if (attempt >= UPDATE_RETRY_ATTEMPTS || shutdownStarted() || !RETRYABLE_UPDATE_STATUS.has(error.statusCode)) throw error;
      // Учитываем Retry-After, но не ждём больше предела: длинная пауза
      // источника не должна блокировать проверку остальных компонентов.
      const backoffMs = UPDATE_RETRY_BASE_DELAY_MS * 2 ** attempt;
      const waitMs = Math.min(
        UPDATE_RETRY_MAX_DELAY_MS,
        Math.max(backoffMs, Number(error.retryAfterMs) || 0)
      );
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  const chunks = [];
  for await (const chunk of result.response) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function downloadFileTo(url, destination, options = {}) {
  const result = await followRedirects(url, {
    timeoutMs: options.timeoutMs || 120_000,
    allowedHosts: options.allowedHosts
  });
  const total = Number(result.headers['content-length'] || 0);
  const hash = crypto.createHash(options.algorithm || 'sha512');
  const writeStream = fs.createWriteStream(destination);
  let downloaded = 0;
  let lastPercent = -1;
  let lastUnknownLengthBucket = -1;

  await new Promise((resolve, reject) => {
    result.response.on('data', chunk => {
      hash.update(chunk);
      downloaded += chunk.length;
      if (total > 0) {
        const percent = Math.min(99, Math.floor(downloaded / total * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          options.onProgress?.({ percent, downloaded, total });
        }
      } else {
        // Без content-length процент неизвестен. Событие на каждый чанк
        // заваливало бы renderer одинаковыми сообщениями; одного на мегабайт
        // достаточно, чтобы показать «качается без процента».
        const bucket = Math.floor(downloaded / (1024 * 1024));
        if (bucket !== lastUnknownLengthBucket) {
          lastUnknownLengthBucket = bucket;
          options.onProgress?.({ percent: 0, downloaded, total });
        }
      }
      // Диск может отставать от сети: без backpressure большой FFmpeg начнёт
      // копиться в буферах и оперативной памяти.
      if (writeStream.write(chunk) === false) result.response.pause();
    });
    writeStream.on('drain', () => result.response.resume());
    result.response.on('error', error => finishDownload(error));
    writeStream.on('error', error => finishDownload(error));
    result.response.on('end', () => writeStream.end());
    writeStream.on('close', () => finishDownload(null));

    async function finishDownload(error) {
      if (finishDownload.settled) return;
      finishDownload.settled = true;
      if (error) {
        try { writeStream.destroy(); } catch {}
        // И поток ответа тоже: иначе сокет зависнет до таймаута запроса (120 с).
        try { result.response.destroy(); } catch {}
        reject(error);
        return;
      }
      resolve();
    }
  });

  const stat = await fs.promises.stat(destination).catch(() => null);
  if (!stat || stat.size < (options.minimumBytes || 0)) {
    await fs.promises.rm(destination, { force: true });
    const error = new Error('Downloaded component file is too small.');
    error.code = 'updatesDownloadFailed';
    throw error;
  }

  if (options.expectedChecksum) {
    const actual = hash.digest('hex');
    if (actual !== String(options.expectedChecksum).toLowerCase()) {
      await fs.promises.rm(destination, { force: true });
      const error = new Error('Downloaded component checksum mismatch.');
      error.code = 'updatesChecksumFailed';
      throw error;
    }
  }
}

module.exports = {
  runProcess,
  executableVersionSafe,
  verifyExecutableVersion,
  resolveSevenZipExecutable,
  followRedirects,
  readText,
  downloadFileTo
};