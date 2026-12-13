/**
 * Хранилище компонентов в профиле пользователя (%APPDATA%/hdab/components).
 *
 * Указатели current.json/previous.json, атомарная запись, очистка старых
 * версий и выбор активного исполняемого файла. Пути проверяются так, чтобы
 * повреждённый current.json не мог вывести бинарник за пределы каталога
 * компонента.
 */

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { isPathInside } = require('./paths.js');
const { COMPONENTS } = require('./updates-state.js');
const { isSafeVersion, isSafeComponentRelativePath } = require('./updates-versioning.js');

function componentsRoot() {
  return path.join(app.getPath('userData'), 'components');
}

function componentDirectory(name) {
  return path.join(componentsRoot(), COMPONENTS[name].id);
}

function currentEntryPath(name) {
  return path.join(componentDirectory(name), 'current.json');
}

function previousEntryPath(name) {
  return path.join(componentDirectory(name), 'previous.json');
}

function readEntry(filePath, name) {
  const root = componentDirectory(name);
  try {
    if (!fs.existsSync(filePath)) return null;
    const entry = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const version = String(entry?.version || '');
    const executableRelative = String(entry?.executable || '');
    if (!isSafeVersion(version) || !isSafeComponentRelativePath(executableRelative)) return null;
    const executablePath = path.resolve(root, executableRelative);
    if (!isPathInside(root, executablePath)) return null;
    return {
      version,
      executable: executableRelative,
      executablePath,
      checksum: String(entry?.checksum || ''),
      algorithm: String(entry?.algorithm || ''),
      checksumKind: String(entry?.checksumKind || (name === 'ffmpeg' ? 'archive' : 'executable')),
      activatedAt: String(entry?.activatedAt || '')
    };
  } catch {
    // Повреждённый указатель не должен ломать запуск: компонент считается
    // отсутствующим, а getComponentExecutable сообщит об этом ошибкой.
    return null;
  }
}

function readCurrentEntry(name) {
  const entry = readEntry(currentEntryPath(name), name);
  if (entry && fs.existsSync(entry.executablePath)) return entry;
  return null;
}

function cleanupStaleDownloads(name) {
  const root = componentDirectory(name);
  if (!fs.existsSync(root)) return;
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    const isStaleDirectory = item.isDirectory() && item.name.startsWith('.download-');
    const isStaleFile = item.isFile() && item.name.endsWith('.tmp');
    if (!isStaleDirectory && !isStaleFile) continue;
    try {
      fs.rmSync(path.join(root, item.name), { recursive: true, force: true });
    } catch {
      // Инсталлятор антивируса или предыдущий процесс могут кратко держать файл.
    }
  }
}

async function renameWithRetry(sourcePath, targetPath, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      await fs.promises.rename(sourcePath, targetPath);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

function writeEntryAtomically(filePath, entry) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(entry, null, 2));
  try {
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    fs.rmSync(filePath, { force: true });
    fs.renameSync(temporaryPath, filePath);
  }
}

function activateEntry(name, entry) {
  const previousEntry = readEntry(currentEntryPath(name), name);
  writeEntryAtomically(currentEntryPath(name), entry);
  if (previousEntry) writeEntryAtomically(previousEntryPath(name), previousEntry);
  else fs.rmSync(previousEntryPath(name), { force: true });
  cleanupOldVersions(name);
}

function cleanupOldVersions(name) {
  const root = componentDirectory(name);
  if (!fs.existsSync(root)) return;
  const keep = new Set();
  for (const entryPath of [currentEntryPath(name), previousEntryPath(name)]) {
    const entry = readEntry(entryPath, name);
    if (!entry) continue;
    keep.add(path.resolve(path.dirname(entry.executablePath)));
  }
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    const itemPath = path.join(root, item.name);
    if (!item.isDirectory()) continue;
    if (keep.has(path.resolve(itemPath))) continue;
    try {
      fs.rmSync(itemPath, { recursive: true, force: true });
    } catch {
      // Windows может удерживать старую версию: она удалится в следующий раз.
    }
  }
}

function resolveActiveComponentSync(name) {
  const current = readCurrentEntry(name);
  if (current) {
    return { path: current.executablePath, source: 'updated', version: current.version, current };
  }
  return { path: null, source: 'missing', version: '' };
}

function getComponentExecutable(name, options = {}) {
  const active = resolveActiveComponentSync(name);
  if (active.path) return active.path;
  if (options.optional) return null;
  const componentId = COMPONENTS[name].id;
  throw new Error(`Не найден ${componentId}. Проверьте %APPDATA%/hdab/components/${componentId} или нажмите «Проверить обновления».`);
}

async function findFileRecursively(directory, fileName) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const itemPath = path.join(directory, item.name);
    if (item.isDirectory()) {
      const found = await findFileRecursively(itemPath, fileName);
      if (found) return found;
    } else if (item.name === fileName) {
      return itemPath;
    }
  }
  return null;
}

module.exports = {
  componentDirectory,
  readCurrentEntry,
  cleanupStaleDownloads,
  renameWithRetry,
  activateEntry,
  resolveActiveComponentSync,
  getComponentExecutable,
  findFileRecursively
};