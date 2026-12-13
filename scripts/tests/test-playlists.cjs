// Плейлисты — самостоятельные библиотеки: трек принадлежит ровно одному
// плейлисту, общего пула нет. Домен настроек работает против настоящей
// временной базы: имена, импорт с дедупликацией ПО СОСТАВУ плейлиста, порядок,
// удаление трера и удаление плейлиста вместе со своей библиотекой.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');

const root = path.resolve(__dirname, '..', '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-playlists-'));
const userDataPath = path.join(tempRoot, 'userData');
const appDataPath = path.join(tempRoot, 'appData');
const sourcesDirectory = path.join(tempRoot, 'music');
fs.mkdirSync(userDataPath, { recursive: true });
fs.mkdirSync(sourcesDirectory, { recursive: true });

const appStub = {
  isPackaged: false,
  getAppPath: () => tempRoot,
  getPath: name => {
    if (name === 'appData') return appDataPath;
    if (name === 'userData') return userDataPath;
    if (name === 'exe') return path.join(tempRoot, 'hdab.exe');
    return tempRoot;
  }
};
const electronStub = {
  app: appStub,
  ipcMain: { handle() {}, on() {} },
  BrowserWindow: class {},
  dialog: { showErrorBox() {} },
  webContents: { getAllWebContents: () => [] },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptStringAsync: async value => ({
      result: Buffer.from(value).toString('utf8').replace(/^enc:/, ''),
      shouldReEncrypt: false
    })
  },
  protocol: { registerSchemesAsPrivileged() {}, handle() {} }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return electronStub;
  return originalLoad.apply(this, arguments);
};

function createAudioFile(name) {
  const filePath = path.join(sourcesDirectory, name);
  fs.writeFileSync(filePath, 'audio');
  return filePath;
}

// Файл импорта: домен ждёт { name, path, sourcePath } и проверяет доступность.
function importFile(name) {
  const filePath = createAudioFile(name);
  return { name, path: filePath, sourcePath: filePath };
}

function managedImport(name) {
  const filePath = path.join(userDataPath, 'library', 'extracted', name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'managed audio');
  return { name, path: filePath, sourcePath: path.join(sourcesDirectory, `${name}.mp4`), managedFile: true, extractedFromVideo: true };
}

async function main() {
  const I = require(path.join(root, 'src', 'domains', 'settings.js'));
  await I.initializeSettingsDatabase();

  // 1. Свежая база: плейлистов нет, загрузка не падает.
  assert.deepEqual(await I.loadPlaylists(), [], 'a fresh database has no playlists');

  // 2. Имя: пробелы сжимаются, пустое и слишком длинное — отказ.
  const created = await I.createPlaylist('  Вечернее   настроение ');
  assert.equal(created.name, 'Вечернее настроение', 'repeated whitespace is collapsed');
  assert.deepEqual(created.tracks, []);
  assert.equal(created.trackCount, 0);
  await assert.rejects(() => I.createPlaylist('   '), /Введите название/, 'an empty name is refused');
  await assert.rejects(
    () => I.createPlaylist('я'.repeat(101)),
    /до 100 символов/,
    'a too long name is refused'
  );

  // 3. Импорт в плейлист: трек принадлежит ему.
  const imported = await I.persistImportedPlaylistTracks(created.id, [importFile('one.mp3'), importFile('two.flac')]);
  assert.equal(imported.tracks.length, 2);
  assert.deepEqual(imported.duplicates, []);
  let playlists = await I.loadPlaylists();
  assert.equal(playlists[0].trackCount, 2, 'the playlist owns its tracks');
  assert.deepEqual((await I.loadPlaylistTracks(created.id)).map(track => track.name), ['one.mp3', 'two.flac']);

  // Дедупликация по составу ЭТОГО плейлиста: чужой библиотеке файл не помеха.
  const second = await I.createPlaylist('Второе');
  const crossImport = await I.persistImportedPlaylistTracks(second.id, [importFile('one.mp3')]);
  assert.equal(crossImport.duplicates.length, 0, 'the same file may live in another playlist');
  assert.equal(crossImport.tracks.length, 1);

  // А вот повторный импорт в свой плейлист — дубликат.
  const repeat = await I.persistImportedPlaylistTracks(created.id, [importFile('one.mp3')]);
  assert.deepEqual(repeat.duplicates, ['one.mp3']);
  assert.deepEqual(repeat.tracks, []);
  assert.equal((await I.loadPlaylists())[0].trackCount, 2, 'a refused duplicate changes nothing');

  // Импорт в несуществующий плейлист — отказ.
  await assert.rejects(
    () => I.persistImportedPlaylistTracks('ghost', [importFile('three.mp3')]),
    /Плейлист не найден/
  );

  // 4. Порядок: полный состав в новом порядке, частичный — отказ.
  const ordered = await I.loadPlaylistTracks(created.id);
  const reversed = await I.reorderPlaylistTracks(created.id, [ordered[1].id, ordered[0].id]);
  assert.deepEqual(reversed.order, [ordered[1].id, ordered[0].id]);
  assert.deepEqual((await I.loadPlaylistTracks(created.id)).map(track => track.name), ['two.flac', 'one.mp3']);
  await assert.rejects(
    () => I.reorderPlaylistTracks(created.id, [ordered[0].id]),
    /не совпадает/,
    'a partial list must not reorder the playlist'
  );
  await assert.rejects(
    () => I.reorderPlaylistTracks('ghost', [ordered[0].id]),
    /Плейлист не найден/
  );
  // Дубликаты той же длины, что и состав, раньше проходили валидацию и
  // портили позиции: трек получал новую позицию дважды, другой — старую.
  await assert.rejects(
    () => I.reorderPlaylistTracks(created.id, [ordered[0].id, ordered[0].id]),
    /не совпадает/,
    'duplicate ids must not reorder the playlist'
  );
  assert.deepEqual((await I.loadPlaylistTracks(created.id)).map(track => track.name), ['two.flac', 'one.mp3'],
    'a rejected reorder keeps the stored order');

  // 5. Удаление трека: уходит из своего плейлиста, чужая библиотека цела.
  const victimId = (await I.loadPlaylistTracks(second.id))[0].id;
  const removed = await I.removePlaylistTrack(second.id, victimId);
  assert.deepEqual(removed, { ok: true, removed: true });
  assert.deepEqual((await I.loadPlaylistTracks(second.id)).map(track => track.name), []);
  const firstTrackId = (await I.loadPlaylistTracks(created.id))[0].id;
  const foreignRemoval = await I.removePlaylistTrack(second.id, firstTrackId);
  assert.equal(foreignRemoval.removed, false, 'a track of another playlist cannot be removed');
  assert.equal((await I.loadPlaylistTracks(created.id)).length, 2, 'the first playlist is untouched');

  // Уже удалённый трек — отчёт, а не ошибка.
  const again = await I.removePlaylistTrack(second.id, victimId);
  assert.equal(again.removed, false);

  // Managed audio is removed with its track; imported originals are untouched.
  const managedTrack = await I.persistImportedPlaylistTracks(second.id, [managedImport('single.flac')]);
  const managedPath = managedTrack.tracks[0].path;
  await I.removePlaylistTrack(second.id, managedTrack.tracks[0].id);
  assert.equal(fs.existsSync(managedPath), false, 'a removed managed file is cleaned up');

  // A managed path shared by another row is kept until its last reference is removed.
  const sharedPath = path.join(userDataPath, 'library', 'extracted', 'shared.flac');
  fs.writeFileSync(sharedPath, 'shared managed audio');
  const sharedSource = path.join(sourcesDirectory, 'shared-video.mp4');
  const sharedTracks = await I.persistImportedPlaylistTracks(second.id, [
    { name: 'shared-a.flac', path: sharedPath, sourcePath: `${sharedSource}-a`, managedFile: true },
    { name: 'shared-b.flac', path: sharedPath, sourcePath: `${sharedSource}-b`, managedFile: true }
  ]);
  await I.removePlaylistTrack(second.id, sharedTracks.tracks[0].id);
  assert.equal(fs.existsSync(sharedPath), true, 'a shared managed file remains while referenced');
  await I.removePlaylistTrack(second.id, sharedTracks.tracks[1].id);
  assert.equal(fs.existsSync(sharedPath), false, 'a shared managed file is removed after its last reference');

  // Дедупликация не удаляет managed-файл, на который ссылается другой плейлист.
  const referencedPath = path.join(userDataPath, 'library', 'extracted', 'cross-playlist.flac');
  const duplicatePath = path.join(userDataPath, 'library', 'extracted', 'duplicate.flac');
  fs.writeFileSync(referencedPath, 'still referenced');
  fs.writeFileSync(duplicatePath, 'duplicate row');
  const duplicateSource = path.join(sourcesDirectory, 'cross-playlist.mp4');
  const owner = await I.persistImportedPlaylistTracks(created.id, [
    { name: 'owner.flac', path: referencedPath, sourcePath: `${duplicateSource}-owner`, managedFile: true }
  ]);
  await I.persistImportedPlaylistTracks(second.id, [
    { name: 'duplicate.flac', path: duplicatePath, sourcePath: duplicateSource, managedFile: true }
  ]);
  const deduplicated = await I.persistImportedPlaylistTracks(second.id, [
    { name: 'same-source.flac', path: referencedPath, sourcePath: duplicateSource, managedFile: true }
  ]);
  assert.deepEqual(deduplicated.duplicates, ['same-source.flac']);
  assert.equal(fs.existsSync(referencedPath), true, 'dedup cleanup keeps a file still referenced by another playlist');
  await I.removePlaylistTrack(created.id, owner.tracks[0].id);
  assert.equal(fs.existsSync(referencedPath), false, 'the shared file is cleaned after its final reference is removed');

  // 6. Переименование и удаление.
  await I.renamePlaylist(created.id, 'Танцевальное');
  assert.equal((await I.loadPlaylists())[0].name, 'Танцевальное');
  await assert.rejects(() => I.renamePlaylist('ghost', 'Имя'), /Плейлист не найден/);

  const missing = await I.deletePlaylist('ghost');
  assert.deepEqual(missing, { ok: false, removed: false, message: 'Плейлист не найден.' });

  // Удаление плейлиста удаляет его библиотеку: остальные плейлисты целы.
  const deleted = await I.deletePlaylist('ghost');
  assert.equal(deleted.ok, false);
  const deletion = await I.deletePlaylist(created.id);
  assert.equal(deletion.removed, true);
  assert.equal(deletion.removedTracks, 2, 'the playlist reports how many tracks it took');
  assert.deepEqual((await I.loadPlaylists()).map(playlist => playlist.name), ['Второе']);
  assert.deepEqual(await I.loadPlaylistTracks(created.id), []);

  // 7. Персистентность: модуль перезагружается, состояние читается с диска.
  const settingsPath = path.join(root, 'src', 'domains', 'settings.js');
  delete require.cache[settingsPath];
  const reopened = require(settingsPath);
  await reopened.initializeSettingsDatabase();
  const persisted = await reopened.loadPlaylists();
  assert.deepEqual(persisted.map(playlist => playlist.name), ['Второе']);
  assert.equal(persisted[0].trackCount, 1);

  // 8. Лимита треков в плейлисте нет: batch больше прежней константы
  // MAX_PLAYLIST_TRACKS (1000) сохраняется целиком, сама константа убрана.
  assert.equal(reopened.MAX_PLAYLIST_TRACKS, undefined, 'the track-limit constant is removed');
  const bigBatch = [];
  for (let i = 0; i < 1001; i++) bigBatch.push(importFile(`bulk-${String(i).padStart(4, '0')}.mp3`));
  const bulk = await reopened.persistImportedPlaylistTracks(persisted[0].id, bigBatch);
  assert.equal(bulk.tracks.length, 1001, 'no track cap: the whole batch is stored');
  assert.deepEqual(bulk.duplicates, []);
  assert.equal((await reopened.loadPlaylists())[0].trackCount, 1002);

  reopened.closeSettingsDatabase();

  console.log('Playlists domain test passed: standalone libraries, names, import, order, deletion and no track limit.');
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    Module._load = originalLoad;
    try {
      const cached = require.cache[path.join(root, 'src', 'domains', 'settings.js')];
      if (cached?.exports?.getSettingsDatabase()) cached.exports.closeSettingsDatabase();
    } catch {}
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });