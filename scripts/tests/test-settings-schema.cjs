// Verifies the in-place upgrade from settings schema v3 to the current schema.
// The test runs the real initializeSettingsDatabase/saveDiscordProfile/loadDiscordProfile
// functions against a temporary profile directory, never the project data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const initSqlJs = require('sql.js/dist/sql-wasm-inline.js');

const root = path.resolve(__dirname, '..', '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-schema-'));
const appDataPath = path.join(tempRoot, 'appData');
// Хранилище живёт в userData — там же, где кеш вкладок.
const userDataPath = path.join(tempRoot, 'userData');
const profileDirectory = userDataPath;
const databasePath = path.join(profileDirectory, 'hdab.sqlite');

const noop = () => {};
const appStub = {
  isPackaged: true,
  getAppPath: () => tempRoot,
  getPath: name => {
    if (name === 'appData') return appDataPath;
    if (name === 'userData') return userDataPath;
    if (name === 'exe') return path.join(tempRoot, 'hdab.exe');
    return tempRoot;
  },
  requestSingleInstanceLock: () => true,
  get whenReady() { return () => new Promise(() => {}); },
  on: () => appStub,
  once: () => appStub,
  quit: noop,
  commandLine: { appendSwitch: noop },
  disableHardwareAcceleration: noop
};

const safeStorageStub = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
  decryptStringAsync: async value => ({
    result: Buffer.from(value).toString('utf8').replace(/^enc:/, ''),
    shouldReEncrypt: false
  })
};

const electronStub = {
  app: appStub,
  ipcMain: { handle: noop, on: noop, removeListener: noop },
  BrowserWindow: class {},
  dialog: { showErrorBox: noop },
  webContents: { getAllWebContents: () => [] },
  safeStorage: safeStorageStub,
  protocol: { registerSchemesAsPrivileged: noop, handle: noop }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return electronStub;
  return originalLoad.apply(this, arguments);
};

async function createVersionThreeDatabase() {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`
    CREATE TABLE discord_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token_ciphertext TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      voice_channel_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  database.run(
    'INSERT INTO discord_profile (id, token_ciphertext, guild_id, voice_channel_id, updated_at) VALUES (1, ?, ?, ?, ?)',
    ['old-ciphertext', 'old-guild', 'old-channel', '2026-01-01T00:00:00.000Z']
  );
  // Библиотека по схеме v3: колонки position ещё нет — её добавляет v5.
  database.run(`
    CREATE TABLE library_tracks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source_path TEXT NOT NULL,
      playback_path TEXT NOT NULL,
      extracted_from_video INTEGER NOT NULL DEFAULT 0,
      managed_file INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `);
  const libraryRows = [
    ['t1', 'First', '/src/a.mp3', '/play/a.mp3', 0, 0, '2026-01-01T00:00:00.000Z'],
    ['t2', 'Second', '/src/b.mp3', '/play/b.mp3', 0, 0, '2026-01-02T00:00:00.000Z'],
    ['t3', 'Third', '/src/c.mp3', '/play/c.mp3', 0, 0, '2026-01-03T00:00:00.000Z']
  ];
  for (const row of libraryRows) {
    database.run(
      'INSERT INTO library_tracks (id, name, source_path, playback_path, extracted_from_video, managed_file, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      row
    );
  }
  database.run('PRAGMA user_version = 3');
  fs.mkdirSync(profileDirectory, { recursive: true });
  fs.writeFileSync(databasePath, Buffer.from(database.export()));
  database.close();
}

async function readSchemaVersion() {
  const SQL = await initSqlJs();
  const database = new SQL.Database(new Uint8Array(fs.readFileSync(databasePath)));
  const version = database.exec('PRAGMA user_version')?.[0]?.values?.[0]?.[0] || 0;
  const columns = (database.exec('PRAGMA table_info(discord_profile)')?.[0]?.values || []).map(row => row[1]);
  const trackColumns = (database.exec('PRAGMA table_info(library_tracks)')?.[0]?.values || []).map(row => row[1]);
  const indexes = (database.exec('PRAGMA index_list(library_tracks)')?.[0]?.values || []).map(row => row[1]);
  database.close();
  return { version, columns, trackColumns, indexes };
}

async function main() {
  await createVersionThreeDatabase();

  // Домен настроек — самостоятельный модуль: main.js больше не содержит его код.
  const I = require(path.join(root, 'src', 'domains', 'settings.js'));

  await I.initializeSettingsDatabase();

  const schema = await readSchemaVersion();
  assert.equal(I.SETTINGS_SCHEMA_VERSION, 8);
  assert.equal(schema.version, 8, 'database user_version must be upgraded to 8');
  assert.ok(schema.trackColumns.includes('position'), 'missing v5 column position in library_tracks');
  assert.ok(schema.trackColumns.includes('playlist_id'), 'missing v7 column playlist_id in library_tracks');
  for (const index of ['idx_library_tracks_playlist_position', 'idx_library_tracks_playlist_source']) {
    assert.ok(schema.indexes.includes(index), `missing v8 index ${index}`);
  }
  for (const column of ['guild_name', 'channel_name', 'bot_tag']) {
    assert.ok(schema.columns.includes(column), `missing v4 column ${column}`);
  }

  // The v3 profile row must survive the migration with empty display names.
  const migrated = I.selectDiscordProfile();
  assert.equal(migrated.guildId, 'old-guild');
  assert.equal(migrated.channelId, 'old-channel');
  assert.equal(migrated.tokenCiphertext, 'old-ciphertext');
  assert.equal(migrated.guildName, '');
  assert.equal(migrated.channelName, '');
  assert.equal(migrated.botTag, '');

  await I.saveDiscordProfile({
    token: 'new-token',
    guildId: 'new-guild',
    channelId: 'new-channel',
    guildName: 'My Server',
    channelName: 'Music',
    botTag: 'Hjvfy#1234'
  });

  const loaded = await I.loadDiscordProfile();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.token, 'new-token');
  assert.equal(loaded.guildId, 'new-guild');
  assert.equal(loaded.channelId, 'new-channel');
  assert.equal(loaded.guildName, 'My Server');
  assert.equal(loaded.channelName, 'Music');
  assert.equal(loaded.botTag, 'Hjvfy#1234');

  // Порядок библиотеки: миграция v5 сохраняет прежний порядок, перетаскивание
  // переупорядочивает, неполный и чужой списки отклоняются.
  // Плейлисты на v3-базе не существовали: v7 сажает все треки в собственный
  // плейлист «Library» — общий пул исчезает, но ни один трек не теряется.
  const migratedPlaylists = await I.loadPlaylists();
  assert.equal(migratedPlaylists.length, 1, 'orphan tracks get their own playlist');
  assert.equal(migratedPlaylists[0].name, 'Library');
  assert.equal(migratedPlaylists[0].trackCount, 3, 'every v3 track survives the migration');
  assert.deepEqual(
    migratedPlaylists[0].tracks.map(track => track.name),
    ['First', 'Second', 'Third'],
    'the library order survives the migration'
  );

  const beforeReorder = migratedPlaylists[0].tracks;
  assert.deepEqual(beforeReorder.map(track => track.name), ['First', 'Second', 'Third'],
    'existing library order must survive the v5 migration');

  const reordered = await I.reorderPlaylistTracks(migratedPlaylists[0].id, ['t3', 't1', 't2']);
  assert.deepEqual(reordered.order, ['t3', 't1', 't2']);
  assert.deepEqual((await I.loadPlaylistTracks(migratedPlaylists[0].id)).map(track => track.name), ['Third', 'First', 'Second']);

  await assert.rejects(() => I.reorderPlaylistTracks(migratedPlaylists[0].id, ['t1', 't2']), /не совпадает/,
    'a partial list must not reorder the playlist');
  await assert.rejects(() => I.reorderPlaylistTracks(migratedPlaylists[0].id, ['t1', 't2', 'ghost']), /не совпадает/,
    'a foreign id must not reorder the playlist');
  assert.deepEqual((await I.loadPlaylistTracks(migratedPlaylists[0].id)).map(track => track.name), ['Third', 'First', 'Second'],
    'a rejected reorder must leave the stored order untouched');

  // Профиль из одного токена валиден: после загрузки серверов база получает
  // только токен и тег, поля сервера и канала остаются пустыми.
  await I.saveDiscordProfile({ token: 'token-only', botTag: 'Bot#0002' });
  const tokenOnly = await I.loadDiscordProfile();
  assert.equal(tokenOnly.ok, true);
  assert.equal(tokenOnly.token, 'token-only');
  assert.equal(tokenOnly.botTag, 'Bot#0002');
  assert.equal(tokenOnly.guildId, '');
  assert.equal(tokenOnly.channelId, '');

  // Тема: пикер цвета хранит только #rrggbb, поэтому сохранённый rgba
  // приводится к непрозрачному hex, а прозрачность обводок задаётся в CSS.
  const savedTheme = await I.saveTheme({
    name: 'custom',
    highlightStrength: 150,
    colors: { bg: '#ABC', line: 'rgba(255,255,255,.14)', highlight: '#00FF00' }
  });
  assert.equal(savedTheme.colors.bg, '#aabbcc', 'short hex is expanded for the color picker');
  assert.equal(savedTheme.colors.line, '#ffffff', 'rgba becomes an opaque hex');
  assert.equal(savedTheme.colors.highlight, '#00ff00', 'highlight color is normalized too');
  assert.equal(savedTheme.highlightStrength, 100, 'highlight brightness is clamped to 100');
  assert.equal(savedTheme.colors.text, '#ffffff', 'missing colors fall back to the default theme');
  assert.equal(I.loadTheme().colors.line, '#ffffff', 'the normalized theme round-trips through the database');
  assert.equal(I.loadTheme().colors.highlight, '#00ff00', 'the highlight color survives the round-trip');

  // Состояние сессии: геометрия окна переживает round-trip через базу,
  // а нормализация отсекает мусор.
  const savedBounds = await I.saveWindowBounds({
    x: 10.4, y: 20.6, width: 1000.5, height: 700.5, maximized: false
  });
  assert.deepEqual(savedBounds, { x: 10, y: 21, width: 1001, height: 701, maximized: false });
  assert.deepEqual(I.loadWindowBounds(), savedBounds, 'window geometry survives the round-trip');
  assert.equal(await I.saveWindowBounds({ width: 0, height: 10 }), null, 'invalid geometry is rejected');
  assert.deepEqual(I.loadWindowBounds(), savedBounds, 'a rejected write leaves the stored geometry untouched');

  I.closeSettingsDatabase();
  console.log('Settings schema test passed: v3 → v8 migration, display names and indexes.');
}

// Надёжность записи: fsync перед rename, проверка результата и порядок
// восстановления .tmp → основная → .bak. Профиль тот же: модуль
// перезагружается, поэтому база читается с диска заново.
async function testWriteDurability() {
  const settingsPath = path.join(root, 'src', 'domains', 'settings.js');
  const freshSettings = async () => {
    delete require.cache[settingsPath];
    const settings = require(settingsPath);
    await settings.initializeSettingsDatabase();
    return settings;
  };

  // 1. Запись идёт через временный файл и с fsync.
  const settings = await freshSettings();
  const realOpen = fs.promises.open;
  const opens = [];
  const syncs = [];
  fs.promises.open = async (...args) => {
    opens.push(args[0]);
    const handle = await realOpen(...args);
    const realSync = handle.sync.bind(handle);
    handle.sync = () => { syncs.push(args[0]); return realSync(); };
    return handle;
  };
  await settings.saveUiLanguage('en');
  fs.promises.open = realOpen;

  const tempPath = `${databasePath}.tmp`;
  assert.ok(opens.includes(tempPath), 'the database must be written through its temporary file');
  assert.ok(syncs.includes(tempPath), 'the temporary file must be fsynced before the rename');

  // 2. Зафиксированный файл совпадает со снапшотом базы.
  const exportedSize = Buffer.from(settings.getSettingsDatabase().export()).length;
  assert.equal(fs.statSync(databasePath).size, exportedSize, 'the committed file must match the snapshot');
  settings.closeSettingsDatabase();

  // 3. Испорченный .tmp не переигрывает основную базу и удаляется.
  fs.writeFileSync(tempPath, Buffer.from('partial garbage'));
  const withBrokenTemp = await freshSettings();
  assert.equal(await withBrokenTemp.loadUiLanguage(), 'en', 'a broken temporary file must not win');
  withBrokenTemp.closeSettingsDatabase();
  assert.equal(fs.existsSync(tempPath), false, 'a stale temporary file is cleaned up');

  // 4. Валидный новый .tmp побеждает: прерванная запись — самое свежее
  // состояние, и она фиксируется в основную базу.
  const SQL = await initSqlJs();
  const newer = new SQL.Database(new Uint8Array(fs.readFileSync(databasePath)));
  newer.run("UPDATE app_preferences SET value = 'ru' WHERE key = 'language'");
  fs.writeFileSync(tempPath, Buffer.from(newer.export()));
  newer.close();
  const withNewerTemp = await freshSettings();
  assert.equal(await withNewerTemp.loadUiLanguage(), 'ru', 'an interrupted write must be replayed');
  withNewerTemp.closeSettingsDatabase();
  assert.equal(fs.existsSync(tempPath), false, 'a replayed temporary file is committed');

  // 5. Испорченная основная база откатывается на backup.
  fs.writeFileSync(databasePath, Buffer.from('corrupted main database'));
  const fromBackup = await freshSettings();
  assert.equal(await fromBackup.loadUiLanguage(), 'ru', 'the backup carries the last committed state');
  fromBackup.closeSettingsDatabase();

  // 6. Если испорчены и основная база, и backup, приложение обязано
  // отказаться от старта, а не молча создать пустую базу поверх данных.
  fs.writeFileSync(databasePath, Buffer.from('corrupted main database'));
  fs.writeFileSync(`${databasePath}.bak`, Buffer.from('corrupted backup database'));
  await assert.rejects(
    freshSettings(),
    /Не удалось открыть базу настроек/,
    'unreadable primary and backup must fail loudly instead of resetting the library'
  );
  assert.equal(fs.existsSync(databasePath), true, 'the unreadable primary is preserved for manual recovery');
  assert.equal(fs.existsSync(`${databasePath}.bak`), true, 'the unreadable backup is preserved too');

  console.log('Write durability test passed: fsync, verification, the .tmp → main → .bak order and the both-corrupted refusal.');
}

main()
  .then(() => testWriteDurability())
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
