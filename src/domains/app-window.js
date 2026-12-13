/**
 * Домен окна приложения.
 *
 * Владеет окном, политикой встроенного браузера (только http(s), никаких
 * всплывающих окон) и статусным слоем Discord: discordState — единственный
 * источник правды о подключении, publishDiscordState отправляет его в
 * renderer. Композиция (whenReady, before-quit, регистрация IPC) остаётся
 * в main.js.
 */

const { app, BrowserWindow, dialog, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const {
  setMainWindow: setAudioMainWindow,
  stopLocalPlayback,
  scheduleAudioIdleCheck,
  attachLocalAudioCapture,
  resetLocalAudioState: resetAudioState
} = require('./audio-capture.js');
const { setMainWindow: setMediaMainWindow } = require('./media-import.js');
const {
  loadWindowBounds,
  saveWindowBounds
} = require('./settings.js');

// --- Состояние ---
let win = null;
const discordState = {
  phase: 'disconnected',
  code: '',
  args: {},
  message: '',
  guild: null,
  channel: null,
  audio: 'idle',
  attempt: 0
};


function isAllowedBrowserUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));

  contents.on('will-attach-webview', (attachEvent, webPreferences, params) => {
    // Only the trusted local application window may create the embedded browser.
    if (!win || contents !== win.webContents || !isAllowedBrowserUrl(params.src)) {
      attachEvent.preventDefault();
      return;
    }

    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    params.allowpopups = false;
  });

  if (contents.getType() === 'webview') {
    const validateNavigation = (navigationEvent, targetUrl) => {
      if (!isAllowedBrowserUrl(targetUrl)) navigationEvent.preventDefault();
    };
    contents.on('will-navigate', validateNavigation);
    contents.on('will-redirect', validateNavigation);
    // Страница с beforeunload не должна блокировать закрытие вкладки:
    // пользователь уже нажал крестик, и показать этот диалог в интерфейсе
    // приложения негде.
    contents.on('will-prevent-unload', event => event.preventDefault());
  }
});


// Сохранённые границы могут указывать на отключённый монитор: если они
// не пересекаются ни с одним экраном, открываем окно с размерами по умолчанию.
function savedBoundsMatchDisplay(bounds) {
  if (!bounds) return false;
  if (!screen || typeof screen.getAllDisplays !== 'function') return true;
  try {
    return screen.getAllDisplays().some(display => {
      const area = display.workArea || display.bounds;
      if (!area) return true;
      return bounds.x < area.x + area.width && bounds.x + bounds.width > area.x
        && bounds.y < area.y + area.height && bounds.y + bounds.height > area.y;
    });
  } catch {
    return true;
  }
}

function readSavedWindowBounds() {
  try {
    const bounds = loadWindowBounds();
    return savedBoundsMatchDisplay(bounds) ? bounds : null;
  } catch {
    return null;
  }
}

// Геометрия окна сохраняется при закрытии: на Windows событие close наступает
// раньше before-quit, поэтому мутация попадает в очередь, которую before-quit
// ожидает.
function persistWindowBounds() {
  if (!win || win.isDestroyed()) return;
  try {
    const bounds = win.getBounds();
    const maximized = typeof win.isMaximized === 'function' && win.isMaximized();
    Promise.resolve(saveWindowBounds({ ...bounds, maximized })).catch(error => {
      console.warn('Could not persist window geometry:', error);
    });
  } catch (error) {
    console.warn('Could not read window geometry:', error);
  }
}

function createWindow() {
  const savedBounds = readSavedWindowBounds();
  const windowOptions = {
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: '#101116',
    webPreferences: {
      // Preload лежит в src, а этот модуль — в src/domains.
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true
    }
  };
  // Иконка окна в dev-режиме (npm start): в собранном приложении
  // иконка уже вшита в exe через electron-builder, а build/ в asar не попадает.
  const appIcon = path.join(__dirname, '..', '..', 'build', 'icon.ico');
  if (fs.existsSync(appIcon)) windowOptions.icon = appIcon;
  if (savedBounds) {
    windowOptions.x = savedBounds.x;
    windowOptions.y = savedBounds.y;
    windowOptions.width = savedBounds.width;
    windowOptions.height = savedBounds.height;
  }
  win = new BrowserWindow(windowOptions);

  const mainWindow = win;
  const mainContents = mainWindow.webContents;
  mainContents.on('before-input-event', (event, input) => {
    if (!input.control && !input.meta) return;
    if (input.type !== 'keyDown') return;

    const key = String(input.key || '').toLowerCase();
    const zoomKey = input.code === 'NumpadAdd' || input.code === 'NumpadSubtract'
      || ['+', '=', '-', '_', '0'].includes(key);
    if (!zoomKey) return;

    if (key === '0') {
      mainContents.setZoomFactor(1);
    } else if (key === '-' || key === '_' || input.code === 'NumpadSubtract') {
      mainContents.setZoomFactor(Math.max(0.5, mainContents.getZoomFactor() - 0.1));
    } else {
      mainContents.setZoomFactor(Math.min(2, mainContents.getZoomFactor() + 0.1));
    }
    event.preventDefault();
  });
  // Аудио-домен инициализируется раньше окна: передаём окно ему сейчас.
  setAudioMainWindow(mainWindow);
  setMediaMainWindow(mainWindow);
  // Файлы интерфейса лежат в src, а этот модуль — в src/domains.
  mainWindow.loadFile(path.join(__dirname, '..', 'index.html')).catch(error => {
    console.error('Unable to load the Hjvfy Discord Audio Bot interface:', error);
    if (mainWindow.isDestroyed()) return;
    dialog.showErrorBox(
      'Hjvfy Discord Audio Bot — ошибка загрузки',
      `Не удалось открыть интерфейс приложения.\n\n${error.message || error}`
    );
    if (!mainWindow.isDestroyed()) mainWindow.destroy();
    app.quit();
  });
  const resetLocalPlayback = () => {
    stopLocalPlayback(mainContents);
    scheduleAudioIdleCheck();
  };
  mainContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) resetLocalPlayback();
  });
  mainContents.on('render-process-gone', resetLocalPlayback);
  mainContents.on('did-finish-load', () => {
    attachLocalAudioCapture(mainContents);
  });

  win.on('close', persistWindowBounds);
  win.on('closed', () => {
    resetAudioState();
    win = null;
    if (process.platform !== 'darwin') app.quit();
  });
  if (savedBounds && savedBounds.maximized && typeof win.maximize === 'function') {
    win.maximize();
  }
}


function sendDiscordStatus(status, message = '', extra = {}) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send('discord:status', { status, message, ...extra });
}

function resetDiscordState() {
  Object.assign(discordState, {
    phase: 'disconnected',
    code: '',
    args: {},
    message: '',
    guild: null,
    channel: null,
    audio: 'idle',
    audioCapture: 'idle',
    audioError: '',
    attempt: 0
  });
}

function publishDiscordState(patch = {}) {
  Object.assign(discordState, patch);
  sendDiscordStatus(discordState.phase, discordState.message || '', {
    code: discordState.code || '',
    args: discordState.args || {},
    guild: discordState.guild || null,
    channel: discordState.channel || null,
    audio: discordState.audio || 'idle',
    audioCapture: discordState.audioCapture || 'idle',
    audioError: discordState.audioError || '',
    attempt: discordState.attempt || 0
  });
}


app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});


app.on('activate', () => {
  if (!win) createWindow();
});


// --- Экспорт ---
module.exports = {
  createWindow,
  resetDiscordState,
  publishDiscordState,
  getDiscordState: () => discordState,
  getWindow: () => win,
  // Guard всех IPC-обработчиков: запрос только из окна приложения.
  isTrustedWindowSender: event => Boolean(win && event.sender === win.webContents)
};
