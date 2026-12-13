/**
 * Библиотека домена настроек: плейлисты и треки.
 *
 * Плейлист — самостоятельная библиотека: трек принадлежит ровно одному
 * плейлисту (playlist_id + position), общего пула «Все треки» нет. Все
 * мутации сериализованы очередью ядра (settings-db), откат при сбое записи
 * заменяет дескриптор базы целиком.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isPathInside } = require('./paths.js');
const {
  getDb,
  restoreDatabase,
  serializeSettingsMutation,
  writeSettingsDatabase,
  getLibraryAudioDirectory
} = require('./settings-db.js');

const MAX_PLAYLIST_NAME_LENGTH = 100;
// Лимита треков в плейлисте нет: библиотека растёт свободно.
const MAX_PLAYLISTS = 200;

// Доступность файлов проверяется пакетно и асинхронно: синхронный
// fs.existsSync на каждый трек блокировал event loop main-процесса на N×stat
// при каждой загрузке библиотеки — сотни миллисекунд на большой библиотеке.
async function existingPaths(paths) {
  const checks = await Promise.all(paths.map(async filePath => {
    try {
      await fs.promises.stat(filePath);
      return true;
    } catch {
      return false;
    }
  }));
  return new Set(paths.filter((_filePath, index) => checks[index]));
}

async function readLibraryTracks(playlistId) {
  const database = getDb();
  if (!database) throw new Error('База данных библиотеки ещё не готова.');
  const cleanId = String(playlistId || '').trim();
  const result = database.exec(`
    SELECT id, name, source_path, playback_path, extracted_from_video, managed_file, created_at
    FROM library_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC
  `, [cleanId]);
  if (!result.length) return [];
  const rows = result[0].values.map(row => {
    const [id, name, sourcePath, playbackPath, extracted, managed, createdAt] = row.map(String);
    return {
      id,
      name,
      sourcePath,
      path: playbackPath,
      // Числа приходят строками: Boolean('0') — true, поэтому флаги читаются
      // через Number, иначе каждый трек считался бы управляемым файлом.
      extractedFromVideo: Boolean(Number(extracted)),
      managedFile: Boolean(Number(managed)),
      createdAt,
      playbackPath
    };
  });
  const existing = await existingPaths(rows.map(track => track.playbackPath));
  return rows.map(track => {
    const { playbackPath, ...rest } = track;
    return { ...rest, available: existing.has(playbackPath) };
  });
}

async function loadPlaylistTracks(playlistId) {
  return readLibraryTracks(playlistId);
}

// --- Плейлисты -----------------------------------------------------------
// Плейлист — самостоятельная библиотека: трек принадлежит ровно одному
// плейлисту, состав и порядок живут на самом треке (playlist_id + position).

function normalizePlaylistName(name) {
  const cleaned = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) throw new Error('Введите название плейлиста.');
  if (cleaned.length > MAX_PLAYLIST_NAME_LENGTH) {
    throw new Error(`Название плейлиста до ${MAX_PLAYLIST_NAME_LENGTH} символов.`);
  }
  return cleaned;
}

function normalizePlaylistId(playlistId) {
  const cleanId = String(playlistId || '').trim();
  if (!cleanId || cleanId.length > 64) throw new Error('Некорректный идентификатор плейлиста.');
  return cleanId;
}

function playlistExists(playlistId) {
  const cleanId = String(playlistId ?? '').trim();
  if (!cleanId) return false;
  const found = getDb().exec('SELECT 1 FROM playlists WHERE id = ? LIMIT 1', [cleanId]);
  return Boolean(found.length && found[0].values.length);
}

function nextPlaylistPosition() {
  const row = getDb().exec('SELECT COALESCE(MAX(position), -1) + 1 FROM playlists');
  return Number(row[0]?.values?.[0]?.[0]) || 0;
}

function nextTrackPosition(playlistId) {
  const row = getDb().exec('SELECT COALESCE(MAX(position), -1) + 1 FROM library_tracks WHERE playlist_id = ?', [playlistId]);
  return Number(row[0]?.values?.[0]?.[0]) || 0;
}

async function loadPlaylists() {
  const database = getDb();
  if (!database) throw new Error('База данных библиотеки ещё не готова.');
  const rows = database.exec(`
    SELECT id, name, created_at FROM playlists ORDER BY position ASC, rowid ASC
  `);
  const trackRows = database.exec(`
    SELECT playlist_id, id, name, source_path, playback_path, extracted_from_video, managed_file, created_at
    FROM library_tracks ORDER BY position ASC, rowid ASC
  `);
  const tracksByPlaylist = new Map();
  const allPaths = [];
  for (const row of (trackRows[0]?.values || [])) {
    const [playlistId, id, name, sourcePath, playbackPath, extracted, managed, createdAt] = row.map(String);
    if (!tracksByPlaylist.has(playlistId)) tracksByPlaylist.set(playlistId, []);
    tracksByPlaylist.get(playlistId).push({
      id,
      name,
      sourcePath,
      path: playbackPath,
      // Числа приходят строками: Boolean('0') — true, поэтому флаги читаются
      // через Number, иначе каждый трек считался бы управляемым файлом.
      extractedFromVideo: Boolean(Number(extracted)),
      managedFile: Boolean(Number(managed)),
      createdAt,
      playbackPath
    });
    allPaths.push(playbackPath);
  }
  // Один пакетный запрос вместо existsSync на каждый трек всей библиотеки.
  const existing = await existingPaths(allPaths);
  for (const tracks of tracksByPlaylist.values()) {
    for (const track of tracks) {
      const playbackPath = track.playbackPath;
      delete track.playbackPath;
      track.available = existing.has(playbackPath);
    }
  }
  return (rows[0]?.values || []).map(row => {
    const [id, name, createdAt] = row.map(String);
    const tracks = tracksByPlaylist.get(id) || [];
    return { id, name, createdAt, trackCount: tracks.length, tracks };
  });
}

async function createPlaylist(name) {
  const cleanName = normalizePlaylistName(name);
  return serializeSettingsMutation(async () => {
    if (!getDb()) throw new Error('База данных библиотеки ещё не готова.');
    const existing = getDb().exec('SELECT COUNT(*) FROM playlists');
    const count = Number(existing[0]?.values?.[0]?.[0]) || 0;
    if (count >= MAX_PLAYLISTS) throw new Error(`Можно создать не более ${MAX_PLAYLISTS} плейлистов.`);

    const playlist = {
      id: randomUUID(),
      name: cleanName,
      createdAt: new Date().toISOString()
    };
    const previousDatabase = Buffer.from(getDb().export());
    try {
      getDb().run(
        'INSERT INTO playlists (id, name, created_at, position) VALUES (?, ?, ?, ?)',
        [playlist.id, playlist.name, playlist.createdAt, nextPlaylistPosition()]
      );
      await writeSettingsDatabase();
    } catch (error) {
      restoreDatabase(previousDatabase);
      throw error;
    }
    return { ...playlist, trackCount: 0, tracks: [] };
  });
}

async function renamePlaylist(playlistId, name) {
  const cleanId = normalizePlaylistId(playlistId);
  const cleanName = normalizePlaylistName(name);
  return serializeSettingsMutation(async () => {
    if (!getDb()) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanId)) throw new Error('Плейлист не найден.');

    const previousDatabase = Buffer.from(getDb().export());
    try {
      getDb().run('UPDATE playlists SET name = ? WHERE id = ?', [cleanName, cleanId]);
      await writeSettingsDatabase();
    } catch (error) {
      restoreDatabase(previousDatabase);
      throw error;
    }
    return { ok: true, id: cleanId, name: cleanName };
  });
}

// Удаление плейлиста удаляет и его библиотеку: треки уходят из базы, а
// извлечённые из видео файлы — с диска. Исходные файлы пользователя не
// трогаются: они никогда не принадлежали приложению.
async function deletePlaylist(playlistId) {
  const cleanId = normalizePlaylistId(playlistId);
  return serializeSettingsMutation(async () => {
    if (!getDb()) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanId)) {
      return { ok: false, removed: false, message: 'Плейлист не найден.' };
    }

    const previousDatabase = Buffer.from(getDb().export());
    const tracks = await readLibraryTracks(cleanId);
    let transactionOpen = false;
    try {
      getDb().run('BEGIN IMMEDIATE');
      transactionOpen = true;
      getDb().run('DELETE FROM library_tracks WHERE playlist_id = ?', [cleanId]);
      getDb().run('DELETE FROM playlists WHERE id = ?', [cleanId]);
      getDb().run('COMMIT');
      transactionOpen = false;
      await writeSettingsDatabase();
    } catch (error) {
      if (transactionOpen) {
        try { getDb().run('ROLLBACK'); } catch {}
      }
      restoreDatabase(previousDatabase);
      throw error;
    }
    for (const track of tracks) {
      if (!track.managedFile || await isManagedLibraryPathReferenced(track.path)) continue;
      try { await safeRemoveManagedLibraryFile(track.path); }
      catch (error) { console.warn('Could not delete extracted library audio:', error); }
    }
    return { ok: true, removed: true, removedTracks: tracks.length };
  });
}

// Импорт в библиотеку плейлиста: дедупликация по составу ЭТОГО плейлиста —
// один и тот же файл может лежать в разных плейлистах, они самостоятельны.
async function persistImportedPlaylistTracks(playlistId, importedFiles) {
  const cleanId = normalizePlaylistId(playlistId);
  return serializeSettingsMutation(async () => {
    if (!getDb()) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanId)) throw new Error('Плейлист не найден.');
    if (!Array.isArray(importedFiles) || importedFiles.length === 0) return { tracks: [], duplicates: [] };

    const previousDatabase = Buffer.from(getDb().export());
    const savedTracks = [];
    const duplicates = [];
    // Копии, сделанные ради уже добавленных файлов. Удаляются после COMMIT:
    // файловые операции не должны выполняться внутри открытой транзакции.
    const obsoleteFiles = [];
    let position = nextTrackPosition(cleanId);
    let transactionOpen = false;
    try {
      getDb().run('BEGIN IMMEDIATE');
      transactionOpen = true;
      const statement = getDb().prepare(`
        INSERT INTO library_tracks
        (id, name, source_path, playback_path, extracted_from_video, managed_file, created_at, playlist_id, position)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      try {
        for (const file of importedFiles) {
          const track = {
            id: randomUUID(),
            name: String(file.name || path.basename(file.path)),
            sourcePath: String(file.sourcePath || file.path),
            path: String(file.path),
            extractedFromVideo: Boolean(file.extractedFromVideo),
            managedFile: Boolean(file.managedFile),
            createdAt: new Date().toISOString()
          };
          const alreadyStored = getDb().exec(
            'SELECT 1 FROM library_tracks WHERE playlist_id = ? AND source_path = ? LIMIT 1',
            [cleanId, track.sourcePath]
          );
          if (alreadyStored.length && alreadyStored[0].values.length) {
            // Копию, сделанную ради уже добавленного файла, убираем позже:
            // сбой удаления не должен отменять весь импорт.
            if (track.managedFile) obsoleteFiles.push(track.path);
            duplicates.push(track.name);
            continue;
          }
          statement.run([
            track.id,
            track.name,
            track.sourcePath,
            track.path,
            track.extractedFromVideo ? 1 : 0,
            track.managedFile ? 1 : 0,
            track.createdAt,
            cleanId,
            position
          ]);
          position += 1;
          savedTracks.push(track);
        }
      } finally {
        statement.free();
      }
      getDb().run('COMMIT');
      transactionOpen = false;
      await writeSettingsDatabase();
      await removeManagedFilesQuietly(obsoleteFiles);
      const existing = await existingPaths(savedTracks.map(track => track.path));
      return { tracks: savedTracks.map(track => ({ ...track, available: existing.has(track.path) })), duplicates };
    } catch (error) {
      if (transactionOpen) {
        try { getDb().run('ROLLBACK'); } catch {}
      }
      restoreDatabase(previousDatabase);
      const managedPaths = [
        ...savedTracks.filter(track => track.managedFile).map(track => track.path),
        ...obsoleteFiles
      ];
      await removeManagedFilesQuietly(managedPaths);
      throw error;
    }
  });
}

// Удаление трека из библиотеки плейлиста. Трек обязан принадлежать этому
// плейлисту: чужая библиотека не должна пустеть по чужому запросу.
async function removePlaylistTrack(playlistId, trackId) {
  const cleanPlaylistId = normalizePlaylistId(playlistId);
  const cleanTrackId = String(trackId || '').trim();
  if (!cleanTrackId || cleanTrackId.length > 64) throw new Error('Некорректный идентификатор трека.');

  return serializeSettingsMutation(async () => {
    if (!getDb()) throw new Error('База данных библиотеки ещё не готова.');
    const query = getDb().prepare(`
      SELECT playback_path, managed_file FROM library_tracks
      WHERE id = ? AND playlist_id = ? LIMIT 1
    `);
    let record = null;
    try {
      query.bind([cleanTrackId, cleanPlaylistId]);
      if (query.step()) {
        const row = query.getAsObject();
        record = { path: String(row.playback_path), managedFile: Boolean(row.managed_file) };
      }
    } finally {
      query.free();
    }
    if (!record) return { ok: false, removed: false, message: 'Трек уже отсутствует в библиотеке.' };

    const previousDatabase = Buffer.from(getDb().export());
    let transactionOpen = false;
    try {
      getDb().run('BEGIN IMMEDIATE');
      transactionOpen = true;
      getDb().run('DELETE FROM library_tracks WHERE id = ? AND playlist_id = ?', [cleanTrackId, cleanPlaylistId]);
      // Позиции со сдвигом: дырки в нумерации строк не должно быть.
      const remaining = getDb().exec(
        'SELECT id FROM library_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC',
        [cleanPlaylistId]
      );
      (remaining[0]?.values || []).forEach(([id], index) => {
        getDb().run('UPDATE library_tracks SET position = ? WHERE id = ?', [index, String(id)]);
      });
      getDb().run('COMMIT');
      transactionOpen = false;
      await writeSettingsDatabase();
    } catch (error) {
      if (transactionOpen) {
        try { getDb().run('ROLLBACK'); } catch {}
      }
      restoreDatabase(previousDatabase);
      throw error;
    }

    if (record.managedFile && !(await isManagedLibraryPathReferenced(record.path))) {
      try { await safeRemoveManagedLibraryFile(record.path); }
      catch (error) { console.warn('Could not delete extracted library audio:', error); }
    }
    return { ok: true, removed: true };
  });
}

// Сохраняет порядок треков внутри плейлиста после перетаскивания. Ожидает
// полный состав в новом порядке: частичный список сдвинул бы остальные.
async function reorderPlaylistTracks(playlistId, orderedIds) {
  const cleanPlaylistId = normalizePlaylistId(playlistId);
  return serializeSettingsMutation(async () => {
    if (!getDb()) throw new Error('База данных библиотеки ещё не готова.');
    if (!playlistExists(cleanPlaylistId)) throw new Error('Плейлист не найден.');
    const ids = Array.isArray(orderedIds)
      ? orderedIds.map(id => String(id || '').trim()).filter(id => id && id.length <= 64)
      : [];
    if (!ids.length) throw new Error('Нет треков для изменения порядка.');
    // Дубликаты ломают позиции: часть треков получила бы новую позицию дважды,
    // а часть осталась бы со старой. Список обязан быть точным составом плейлиста.
    const uniqueIds = [...new Set(ids)];

    const existingRows = getDb().exec('SELECT id FROM library_tracks WHERE playlist_id = ?', [cleanPlaylistId]);
    const existingIdSet = new Set((existingRows[0]?.values || []).map(row => String(row[0])));
    if (uniqueIds.length !== existingIdSet.size || !uniqueIds.every(id => existingIdSet.has(id))) {
      throw new Error('Список треков не совпадает с библиотекой.');
    }

    const previousDatabase = Buffer.from(getDb().export());
    try {
      uniqueIds.forEach((id, index) => {
        getDb().run('UPDATE library_tracks SET position = ? WHERE id = ? AND playlist_id = ?', [index, id, cleanPlaylistId]);
      });
      await writeSettingsDatabase();
    } catch (error) {
      restoreDatabase(previousDatabase);
      throw error;
    }
    return { ok: true, order: uniqueIds };
  });
}

async function isManagedLibraryPathReferenced(filePath) {
  const database = getDb();
  if (!database) return true;
  const resolvedPath = path.resolve(String(filePath));
  const rows = database.exec('SELECT playback_path FROM library_tracks WHERE managed_file = 1');
  return (rows[0]?.values || []).some(([storedPath]) => path.resolve(String(storedPath)) === resolvedPath);
}

async function safeRemoveManagedLibraryFile(filePath) {
  const managedDirectory = getLibraryAudioDirectory();
  if (!isPathInside(managedDirectory, filePath)) {
    console.warn('Refusing to delete a library file outside Hjvfy Discord Audio Bot managed storage:', filePath);
    return false;
  }
  await fs.promises.rm(filePath, { force: true });
  return true;
}

// Очистка временных копий импорта: данные уже сохранены в базе, поэтому
// ошибка удаления файла только журналируется и не отменяет результат.
async function removeManagedFilesQuietly(filePaths) {
  for (const filePath of new Set(filePaths.map(filePath => path.resolve(String(filePath))))) {
    try {
      if (await isManagedLibraryPathReferenced(filePath)) continue;
      await safeRemoveManagedLibraryFile(filePath);
    } catch (error) {
      console.warn('Could not delete a managed library copy:', error);
    }
  }
}

module.exports = {
  playlistExists,
  safeRemoveManagedLibraryFile,
  loadPlaylistTracks,
  loadPlaylists,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  persistImportedPlaylistTracks,
  removePlaylistTrack,
  reorderPlaylistTracks
};