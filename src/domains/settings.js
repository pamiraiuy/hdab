/**
 * Публичный API домена настроек и хранилища (фасад).
 *
 * Реализация разложена по подсистемам, но внешнему коду (main.js и другим
 * доменам) единая точка входа остаётся прежней:
 *   - settings-db.js      — SQLite: открытие, миграции, надёжная запись,
 *                           очередь мутаций и key-value app_preferences;
 *   - settings-profile.js — профиль Discord: safeStorage, наследование
 *                           старого ключа, восстановление из резервной базы;
 *   - settings-library.js — плейлисты и треки библиотеки;
 *   - settings-prefs.js   — язык интерфейса, громкости, тема и геометрия
 *                           окна.
 */

const settingsDb = require('./settings-db.js');
const settingsProfile = require('./settings-profile.js');
const settingsLibrary = require('./settings-library.js');
const settingsPrefs = require('./settings-prefs.js');

module.exports = {
  setShutdownGuard: settingsDb.setShutdownGuard,
  playlistExists: settingsLibrary.playlistExists,
  SETTINGS_SCHEMA_VERSION: settingsDb.SETTINGS_SCHEMA_VERSION,
  initializeSettingsDatabase: settingsDb.initializeSettingsDatabase,
  getSettingsDatabase: settingsDb.getSettingsDatabase,
  closeSettingsDatabase: settingsDb.closeSettingsDatabase,
  // Очередь мутаций нужна main-процессу при завершении: коммит базы не должен
  // прерываться сетевым таймаутом.
  getSettingsMutationQueue: settingsDb.getSettingsMutationQueue,
  getLibraryAudioDirectory: settingsDb.getLibraryAudioDirectory,
  adoptLegacySafeStorageKey: settingsProfile.adoptLegacySafeStorageKey,
  describeTokenReadFailure: settingsProfile.describeTokenReadFailure,
  selectDiscordProfile: settingsProfile.selectDiscordProfile,
  saveDiscordProfile: settingsProfile.saveDiscordProfile,
  loadDiscordProfile: settingsProfile.loadDiscordProfile,
  safeRemoveManagedLibraryFile: settingsLibrary.safeRemoveManagedLibraryFile,
  loadPlaylistTracks: settingsLibrary.loadPlaylistTracks,
  loadPlaylists: settingsLibrary.loadPlaylists,
  createPlaylist: settingsLibrary.createPlaylist,
  renamePlaylist: settingsLibrary.renamePlaylist,
  deletePlaylist: settingsLibrary.deletePlaylist,
  persistImportedPlaylistTracks: settingsLibrary.persistImportedPlaylistTracks,
  removePlaylistTrack: settingsLibrary.removePlaylistTrack,
  reorderPlaylistTracks: settingsLibrary.reorderPlaylistTracks,
  loadUiLanguage: settingsPrefs.loadUiLanguage,
  saveUiLanguage: settingsPrefs.saveUiLanguage,
  loadMusicVolume: settingsPrefs.loadMusicVolume,
  saveMusicVolume: settingsPrefs.saveMusicVolume,
  loadBrowserVolume: settingsPrefs.loadBrowserVolume,
  saveBrowserVolume: settingsPrefs.saveBrowserVolume,
  loadTheme: settingsPrefs.loadTheme,
  saveTheme: settingsPrefs.saveTheme,
  loadWindowBounds: settingsPrefs.loadWindowBounds,
  saveWindowBounds: settingsPrefs.saveWindowBounds
};