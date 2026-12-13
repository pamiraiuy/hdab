/**
 * Ядро SQLite домена настроек.
 *
 * Открытие базы с миграцией схемы и переносом старых профилей, надёжная
 * запись (fsync + атомарный rename), сериализованная очередь мутаций и
 * key-value хелперы таблицы app_preferences. Остальные модули настроек
 * (профиль Discord, плейлисты, параметры) работают с базой через эти
 * функции: откат после сбоя записи целиком заменяет дескриптор через
 * restoreDatabase().
 */

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');
const { isPathInside } = require('./paths.js');

// Признак закрытия приложения живёт в main-процессе: сюда он передаётся
// явно, чтобы домен не зависел от порядка инициализации.
let shutdownStarted = () => false;
function setShutdownGuard(provider) {
  shutdownStarted = typeof provider === 'function' ? provider : () => false;
}

// Куда распаковывается извлечённое из видео аудио.
let libraryAudioDirectory = null;
let settingsSql = null;
let settingsDb = null;
let settingsDbPath = null;
let settingsMutationQueue = Promise.resolve();

// Версия 7 делает плейлисты самостоятельными библиотеками: трек принадлежит
// ровно одному плейлисту (колонка playlist_id), общего пула «Все треки» нет.
// Версия 6 держала состав в таблице членства — она переносится в колонку.
// Версия 8 добавляет индексы под выборку состава плейлиста и дедупликацию
// импорта: без них эти запросы просматривают всю таблицу треков.
const SETTINGS_SCHEMA_VERSION = 8;

function getDb() {
  return settingsDb;
}

function getSettingsDbPath() {
  return settingsDbPath;
}

// Открывает новую SQLite-базу из сохранённых байтов (тот же конструктор,
// что использует ядро, — модули настроек не должны знать про sql.js).
function createDatabase(bytes) {
  return new settingsSql.Database(new Uint8Array(bytes));
}

// Откат после сбоя записи: дескриптор целиком заменяется прежними байтами.
function restoreDatabase(previousBytes) {
  if (settingsDb) {
    try { settingsDb.close(); } catch {}
  }
  settingsDb = new settingsSql.Database(new Uint8Array(previousBytes));
}

function closeSettingsDatabase() {
  if (settingsDb) {
    try { settingsDb.close(); } catch {}
    settingsDb = null;
  }
}

// Очередь мутаций нужна main-процессу при завершении: коммит базы не должен
// прерываться сетевым таймаутом.
function getSettingsMutationQueue() {
  return settingsMutationQueue;
}

function settingsDatabasePaths() {
  // База и библиотека живут в профиле пользователя — в той же папке, где
  // Electron держит кеш вкладок. Перенос проекта между машинами не уносит
  // токен, а удаление программы не трогает библиотеку и профиль Discord.
  const directory = app.getPath('userData');
  const database = path.join(directory, 'hdab.sqlite');
  // Прежние расположения остаются источниками миграции: разработческое
  // <проект>/data, устаревшее %APPDATA%/HDAB (другой регистр), SoundBridge
  // и самая ранняя версия, писавшая в data рядом с exe.
  const legacyDirectories = [
    directory,
    path.join(app.getAppPath(), 'data'),
    path.join(app.getPath('appData'), 'HDAB'),
    path.join(app.getPath('appData'), 'SoundBridge')
  ];
  if (app.isPackaged) legacyDirectories.push(path.join(path.dirname(app.getPath('exe')), 'data'));

  return {
    directory,
    database,
    backup: `${database}.bak`,
    // Имена обоих поколений: SoundBridge и HDAB. Целевую папку отсекает
    // проверка путей при миграции.
    legacyDatabases: legacyDirectories.flatMap(legacyDirectory => ['soundbridge.sqlite', 'hdab.sqlite']
      .map(fileName => path.join(legacyDirectory, fileName)))
  };
}

function getLibraryAudioDirectory() {
  if (!libraryAudioDirectory) {
    const storageDirectory = settingsDatabasePaths().directory;
    libraryAudioDirectory = path.join(storageDirectory, 'library', 'extracted');
  }
  return libraryAudioDirectory;
}

function databaseIntegrityCheck(database) {
  const result = database.exec('PRAGMA integrity_check');
  return Boolean(result?.[0]?.values?.[0]?.[0] === 'ok');
}

async function initializeSettingsDatabase() {
  // The inline build embeds the SQLite WebAssembly binary, so packaged
  // Electron builds do not need a separately located .wasm asset.
  settingsSql = await initSqlJs();

  const paths = settingsDatabasePaths();
  settingsDbPath = paths.database;
  const tempPath = `${paths.database}.tmp`;
  await fs.promises.mkdir(paths.directory, { recursive: true });
  await fs.promises.mkdir(getLibraryAudioDirectory(), { recursive: true });

  const openCandidate = async candidate => {
    const bytes = await fs.promises.readFile(candidate);
    const database = createDatabase(bytes);
    if (!databaseIntegrityCheck(database)) {
      database.close();
      throw new Error('SQLite integrity check failed.');
    }
    return database;
  };

  // Migrate older profiles only when the current storage directory has no
  // usable database. Copy rather than move so the previous data remains intact.
  const targetCandidates = [tempPath, paths.database, paths.backup];
  let targetHasValidDatabase = false;
  for (const candidatePath of targetCandidates) {
    if (!fs.existsSync(candidatePath)) continue;
    try {
      const candidateDb = await openCandidate(candidatePath);
      candidateDb.close();
      targetHasValidDatabase = true;
      break;
    } catch (error) {
      console.warn(`Ignoring invalid Hjvfy Discord Audio Bot database candidate ${candidatePath}:`, error.message);
    }
  }

  if (!targetHasValidDatabase) {
    const migrationDatabases = paths.legacyDatabases.filter(Boolean);
    const legacyCandidates = migrationDatabases.flatMap(databasePath => [
      `${databasePath}.tmp`, databasePath, `${databasePath}.bak`
    ]).filter(candidatePath => path.resolve(candidatePath) !== path.resolve(paths.database));
    let legacySource = null;

    for (const candidatePath of legacyCandidates) {
      if (!fs.existsSync(candidatePath)) continue;
      try {
        const candidateDb = await openCandidate(candidatePath);
        candidateDb.close();
        legacySource = candidatePath;
        break;
      } catch (error) {
        console.warn(`Ignoring invalid legacy settings candidate ${candidatePath}:`, error.message);
      }
    }

    if (legacySource) {
      const migrationTempPath = `${paths.database}.migration.tmp`;
      const backupMigrationTempPath = `${paths.backup}.migration.tmp`;
      try {
        await fs.promises.copyFile(legacySource, migrationTempPath);
        await replaceFileAtomically(migrationTempPath, paths.database);

        // The primary database is now committed. Seed its backup from the same
        // validated bytes; a backup-copy failure must not block app startup.
        try {
          await fs.promises.copyFile(paths.database, backupMigrationTempPath);
          await replaceFileAtomically(backupMigrationTempPath, paths.backup);
        } catch (backupError) {
          console.warn('Could not seed the project-local settings backup during migration:', backupError);
        }
        console.info(`Migrated Hjvfy Discord Audio Bot settings from ${legacySource} to ${paths.database}.`);
      } catch (migrationError) {
        await fs.promises.rm(migrationTempPath, { force: true }).catch(() => {});
        throw new Error(
          `Не удалось перенести профиль в постоянную папку Hjvfy Discord Audio Bot. Старые данные сохранены. ${migrationError.message}`,
          { cause: migrationError }
        );
      } finally {
        await fs.promises.rm(backupMigrationTempPath, { force: true }).catch(() => {});
      }
    }
  }

  // A complete .tmp may represent the newest save if Windows closed the app
  // between writing the temp file and renaming it into place.
  const candidates = [
    { kind: 'temporary', file: tempPath },
    { kind: 'primary', file: paths.database },
    { kind: 'backup', file: paths.backup }
  ];
  const existingCandidates = candidates.filter(candidate => fs.existsSync(candidate.file));
  const candidateErrors = [];
  let loadedFrom = null;

  for (const candidate of existingCandidates) {
    try {
      settingsDb = await openCandidate(candidate.file);
      loadedFrom = candidate.kind;
      break;
    } catch (error) {
      candidateErrors.push(`${candidate.kind}: ${error.message}`);
    }
  }

  if (!settingsDb && existingCandidates.length) {
    throw new Error(
      `Не удалось открыть базу настроек, временный файл или резервную копию. Данные не перезаписаны. ${candidateErrors.join('; ')}`
    );
  }
  if (!settingsDb) settingsDb = new settingsSql.Database();

  const existingVersion = settingsDb.exec('PRAGMA user_version')?.[0]?.values?.[0]?.[0] || 0;
  const schemaChanged = existingVersion < SETTINGS_SCHEMA_VERSION;
  if (existingVersion > SETTINGS_SCHEMA_VERSION) {
    throw new Error(`База настроек создана более новой версией Hjvfy Discord Audio Bot (schema ${existingVersion}).`);
  }

  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS discord_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token_ciphertext TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      voice_channel_id TEXT NOT NULL,
      guild_name TEXT NOT NULL DEFAULT '',
      channel_name TEXT NOT NULL DEFAULT '',
      bot_tag TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )
  `);
  // Version 4 adds display names. Existing v3 databases are upgraded in place;
  // PRAGMA table_info keeps the migration idempotent for fresh databases too.
  const profileColumns = new Set(
    (settingsDb.exec('PRAGMA table_info(discord_profile)')?.[0]?.values || []).map(row => row[1])
  );
  for (const [column, definition] of [
    ['guild_name', "TEXT NOT NULL DEFAULT ''"],
    ['channel_name', "TEXT NOT NULL DEFAULT ''"],
    ['bot_tag', "TEXT NOT NULL DEFAULT ''"]
  ]) {
    if (!profileColumns.has(column)) settingsDb.run(`ALTER TABLE discord_profile ADD COLUMN ${column} ${definition}`);
  }
  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS library_tracks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source_path TEXT NOT NULL,
      playback_path TEXT NOT NULL,
      extracted_from_video INTEGER NOT NULL DEFAULT 0,
      managed_file INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    )
  `);
  // Version 5 adds the explicit library order: до сих пор порядок был
  // неявным (created_at, rowid) и перетаскивание негде было сохранить.
  const trackColumns = new Set(
    (settingsDb.exec('PRAGMA table_info(library_tracks)')?.[0]?.values || []).map(row => row[1])
  );
  if (!trackColumns.has('position')) {
    settingsDb.run('ALTER TABLE library_tracks ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
    // Бэкофилл прежним порядком: существующая библиотека не должна
    // перестроиться при обновлении.
    const ordered = settingsDb.exec('SELECT id FROM library_tracks ORDER BY created_at ASC, rowid ASC');
    (ordered[0]?.values || []).forEach(([id], index) => {
      settingsDb.run('UPDATE library_tracks SET position = ? WHERE id = ?', [index, id]);
    });
  }
  settingsDb.run('CREATE INDEX IF NOT EXISTS idx_library_tracks_created ON library_tracks(created_at)');
  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    )
  `);
  // Version 7: каждая библиотека — плейлист. Версия 6 держала состав в
  // таблице членства; membership переносится в колонку самого трека.
  const columns6 = new Set(
    (settingsDb.exec('PRAGMA table_info(library_tracks)')?.[0]?.values || []).map(row => row[1])
  );
  if (!columns6.has('playlist_id')) {
    settingsDb.run('ALTER TABLE library_tracks ADD COLUMN playlist_id TEXT');
    // Библиотекой трека становится его первый плейлист (по порядку плейлистов
    // и позиции в составе). Треки без членства уходят в собственный плейлист:
    // общий пул исчезает, но ни один файл не теряется.
    const membershipTable = settingsDb.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'playlist_tracks' LIMIT 1"
    );
    if (membershipTable.length && membershipTable[0].values.length) {
      settingsDb.run(`
        UPDATE library_tracks SET playlist_id = (
          SELECT pt.playlist_id FROM playlist_tracks pt
          JOIN playlists p ON p.id = pt.playlist_id
          WHERE pt.track_id = library_tracks.id
          ORDER BY p.position ASC, p.rowid ASC, pt.position ASC
          LIMIT 1
        )
      `);
    }
    const orphans = settingsDb.exec('SELECT id FROM library_tracks WHERE playlist_id IS NULL');
    if (orphans.length && orphans[0].values.length) {
      const nextPosition = settingsDb.exec('SELECT COALESCE(MAX(position), -1) + 1 FROM playlists');
      const position = Number(nextPosition[0]?.values?.[0]?.[0]) || 0;
      const libraryPlaylistId = randomUUID();
      settingsDb.run(
        'INSERT INTO playlists (id, name, created_at, position) VALUES (?, ?, ?, ?)',
        [libraryPlaylistId, 'Library', new Date().toISOString(), position]
      );
      settingsDb.run('UPDATE library_tracks SET playlist_id = ? WHERE playlist_id IS NULL', [libraryPlaylistId]);
    }
    // После переноса членства таблица не нужна: порядок живёт в position.
    settingsDb.run('DROP TABLE IF EXISTS playlist_tracks');
  }
  // Version 8: составы плейлистов читаются по (playlist_id, position), а
  // импорт сверяет путь в пределах плейлиста через (playlist_id, source_path).
  // Индексы создаются после миграции v7, когда колонка playlist_id уже есть.
  settingsDb.run(
    'CREATE INDEX IF NOT EXISTS idx_library_tracks_playlist_position ON library_tracks(playlist_id, position)'
  );
  settingsDb.run(
    'CREATE INDEX IF NOT EXISTS idx_library_tracks_playlist_source ON library_tracks(playlist_id, source_path)'
  );
  settingsDb.run(`
    CREATE TABLE IF NOT EXISTS app_preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  settingsDb.run(`PRAGMA user_version = ${SETTINGS_SCHEMA_VERSION}`);

  if (loadedFrom === 'temporary' || loadedFrom === 'backup' || schemaChanged) {
    await writeSettingsDatabase();
    if (loadedFrom === 'temporary' || loadedFrom === 'backup') {
      console.warn(`Hjvfy Discord Audio Bot settings database was restored from its ${loadedFrom} file.`);
    } else if (schemaChanged) {
      console.info(`Hjvfy Discord Audio Bot database schema migrated to version ${SETTINGS_SCHEMA_VERSION}.`);
    }
  } else {
    // A temp left by an interrupted/failed write is ignored when the primary
    // database passed integrity_check.
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }

  await migrateManagedLibraryFiles(paths);
}

async function migrateManagedLibraryFiles(paths) {
  if (!settingsDb) return;
  const newLibraryDirectory = getLibraryAudioDirectory();
  const legacyLibraryDirectories = paths.legacyDatabases
    .map(databasePath => path.join(path.dirname(databasePath), 'library', 'extracted'))
    .filter(oldLibraryDirectory =>
      path.resolve(oldLibraryDirectory) !== path.resolve(newLibraryDirectory)
      && fs.existsSync(oldLibraryDirectory));
  if (!legacyLibraryDirectories.length) return;

  const rows = settingsDb.exec(`
    SELECT id, playback_path FROM library_tracks WHERE managed_file = 1
  `);
  if (!rows.length) return;

  let changed = false;
  for (const [id, oldPath] of rows[0].values) {
    const resolvedOld = path.resolve(String(oldPath));
    const oldLibraryDirectory = legacyLibraryDirectories.find(directory => isPathInside(directory, resolvedOld));
    if (!oldLibraryDirectory || !fs.existsSync(resolvedOld)) continue;
    const destination = path.join(newLibraryDirectory, `${randomUUID()}.flac`);
    try {
      await fs.promises.copyFile(resolvedOld, destination);
      settingsDb.run('UPDATE library_tracks SET playback_path = ? WHERE id = ?', [destination, id]);
      changed = true;
    } catch (error) {
      console.warn('Could not migrate an extracted library audio file:', error);
      await fs.promises.rm(destination, { force: true }).catch(() => {});
    }
  }
  if (changed) await writeSettingsDatabase();
}

async function replaceFileAtomically(sourcePath, targetPath) {
  try {
    await fs.promises.rename(sourcePath, targetPath);
  } catch (error) {
    // Windows may refuse to rename over an existing target. The previous
    // backup remains available while the main database is being replaced.
    if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    await fs.promises.rm(targetPath, { force: true });
    await fs.promises.rename(sourcePath, targetPath);
  }
}

// Запись с fsync: rename подтверждает только метаданные, а содержимое файла
// может не доехать до диска. Для базы с токеном и библиотекой это критично.
async function writeFileDurably(filePath, data) {
  const handle = await fs.promises.open(filePath, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeSettingsDatabase() {
  if (!settingsDb || !settingsDbPath) throw new Error('База настроек ещё не инициализирована.');
  const backupPath = `${settingsDbPath}.bak`;
  const tempPath = `${settingsDbPath}.tmp`;
  const backupTempPath = `${backupPath}.tmp`;
  const data = Buffer.from(settingsDb.export());
  let mainCommitted = false;

  await writeFileDurably(tempPath, data);
  try {
    await replaceFileAtomically(tempPath, settingsDbPath);
    mainCommitted = true;

    // Проверка результата: rename мог «пройти» механически. Несовпадение
    // размера — отказ: вызывающий код вернёт память к прежнему состоянию,
    // а следующие запуски восстановятся из .tmp или .bak.
    const committed = await fs.promises.stat(settingsDbPath);
    if (!committed.isFile() || committed.size !== data.length) {
      throw new Error('Не удалось подтвердить запись базы настроек: размер файла не совпадает.');
    }

    // Refresh the backup only after the new main database is safely in place.
    // If backup refresh fails, the committed main DB remains valid and the old
    // backup is kept rather than turning a successful save into a failure.
    try {
      await fs.promises.copyFile(settingsDbPath, backupTempPath);
      await replaceFileAtomically(backupTempPath, backupPath);
    } catch (backupError) {
      console.warn('Could not refresh the settings database backup:', backupError);
    }
  } catch (error) {
    // A runtime write failure is rolled back by the caller. Do not leave this
    // failed mutation as a valid .tmp that startup could later replay.
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await fs.promises.rm(backupTempPath, { force: true }).catch(() => {});
    if (mainCommitted) await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }
}

function serializeSettingsMutation(operation) {
  if (shutdownStarted()) return Promise.reject(new Error('Приложение закрывается.'));
  const pending = settingsMutationQueue.then(operation, operation);
  settingsMutationQueue = pending.catch(() => {});
  return pending;
}

// --- app_preferences: единое key-value хранилище параметров ------------------
// Чтение и запись сериализованы и нормализуются на стороне вызывающего
// модуля: ядро только отдаёт сырое значение или сохраняет строку.

function readPreference(key) {
  const database = getDb();
  if (!database) throw new Error('База настроек не готова.');
  const statement = database.prepare('SELECT value FROM app_preferences WHERE key = ? LIMIT 1');
  try {
    statement.bind([key]);
    if (!statement.step()) return null;
    return statement.getAsObject().value;
  } finally {
    statement.free();
  }
}

// Запись параметра с тем же откатом, что и у остальных мутаций: при сбое
// базы дескриптор заменяется прежними байтами. Текст отказа строит вызывающий
// модуль (describeFailure): правила перевода в renderer ловят точный русский
// префикс каждого сообщения.
async function persistPreference(key, value, describeFailure) {
  return serializeSettingsMutation(async () => {
    if (!settingsDb) throw new Error('База настроек не готова.');
    const previousDatabase = Buffer.from(settingsDb.export());
    settingsDb.run(`
      INSERT INTO app_preferences (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [key, value, new Date().toISOString()]);
    try {
      await writeSettingsDatabase();
    } catch (error) {
      restoreDatabase(previousDatabase);
      throw new Error(describeFailure(error), { cause: error });
    }
  });
}

// Публичный API ядра. Доступы getDb и friends — для модулей-надстроек
// домена (профиль / плейлисты / параметры); очередь мутаций нужна
// main-процессу при завершении, чтобы коммит базы не прерывался.
module.exports = {
  setShutdownGuard,
  SETTINGS_SCHEMA_VERSION,
  initializeSettingsDatabase,
  closeSettingsDatabase,
  getSettingsDatabase: getDb,
  getSettingsMutationQueue,
  getLibraryAudioDirectory,
  getDb,
  getSettingsDbPath,
  createDatabase,
  restoreDatabase,
  databaseIntegrityCheck,
  writeSettingsDatabase,
  serializeSettingsMutation,
  readPreference,
  persistPreference
};