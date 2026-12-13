const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('hdab', {
  // Плейлисты — самостоятельные библиотеки: импорт, состав и порядок всегда
  // адресованы конкретному плейлисту.
  loadPlaylists: () => ipcRenderer.invoke('playlists:load'),
  createPlaylist: name => ipcRenderer.invoke('playlists:create', name),
  renamePlaylist: (playlistId, name) => ipcRenderer.invoke('playlists:rename', playlistId, name),
  deletePlaylist: playlistId => ipcRenderer.invoke('playlists:delete', playlistId),
  importPlaylistFiles: playlistId => ipcRenderer.invoke('playlists:import', playlistId),
  importDroppedPlaylistFiles: (playlistId, files) => {
    const filePaths = Array.from(files || []).map(file => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    }).filter(Boolean);
    return ipcRenderer.invoke('playlists:import-dropped', playlistId, filePaths);
  },
  removePlaylistTrack: (playlistId, trackId) =>
    ipcRenderer.invoke('playlists:remove-track', playlistId, trackId),
  reorderPlaylistTracks: (playlistId, orderedIds) =>
    ipcRenderer.invoke('playlists:reorder', playlistId, orderedIds),
  onImportProgress: callback => subscribe('files:import-progress', callback),
  loadUiLanguage: () => ipcRenderer.invoke('app-language:load'),
  saveUiLanguage: language => ipcRenderer.invoke('app-language:save', language),
  loadAppInfo: () => ipcRenderer.invoke('app:info'),
  loadDiscordSettings: () => ipcRenderer.invoke('discord:settings:load'),
  discoverDiscordGuilds: details => ipcRenderer.invoke('discord:discover', details),
  discoverDiscordChannels: details => ipcRenderer.invoke('discord:discover-channels', details),
  connectDiscord: details => ipcRenderer.invoke('discord:connect', details),
  disconnectDiscord: () => ipcRenderer.invoke('discord:disconnect'),
  startBrowserAudioCapture: (webContentsId, gain) =>
    ipcRenderer.invoke('audio-capture:start-browser', webContentsId, gain),
  stopBrowserAudioCapture: webContentsId =>
    ipcRenderer.invoke('audio-capture:stop-browser', webContentsId),
  setBrowserAudioVolume: value =>
    ipcRenderer.invoke('audio-capture:set-browser-volume', value),
  loadAudioVolume: () => ipcRenderer.invoke('audio-volume:load'),
  saveMusicVolume: volume => ipcRenderer.invoke('audio-volume:save-music', volume),
  saveBrowserVolume: volume => ipcRenderer.invoke('audio-volume:save-browser', volume),
  downloadVideo: url => ipcRenderer.invoke('ytdlp:download', url),
  cancelVideoDownload: () => ipcRenderer.invoke('ytdlp:cancel'),
  getUpdatesState: () => ipcRenderer.invoke('updates:state'),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  setLocalAudioPlaying: playing =>
    ipcRenderer.send('local-audio:playing', Boolean(playing)),
  onCaptureSourceEnded: callback => subscribe('audio-capture:source-ended', callback),
  onCaptureSourceRestored: callback => subscribe('audio-capture:source-restored', callback),
  onDiscordStatus: callback => subscribe('discord:status', callback),
  onYtDlpProgress: callback => subscribe('ytdlp:progress', callback),
  onUpdateStatus: callback => subscribe('updates:status', callback),
  loadTheme: () => ipcRenderer.invoke('theme:load'),
  saveTheme: theme => ipcRenderer.invoke('theme:save', theme)
});
