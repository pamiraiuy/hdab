/**
 * Параметры домена настроек: таблица app_preferences (key/value).
 *
 * Язык интерфейса, громкости музыки и браузера, тема, позиции продолжения
 * воспроизведения и геометрия окна. Нормализация живёт здесь же: битое или
 * чужое значение не должно ронять приложение при старте. Чтение и запись
 * сериализованы ядром (settings-db).
 */

const { readPreference, persistPreference } = require('./settings-db.js');

function clampStoredVolume(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
}

function loadUiLanguage() {
  const raw = readPreference('language');
  if (raw === null) return 'ru';
  const value = String(raw || '').toLowerCase();
  return value === 'en' ? 'en' : 'ru';
}

function loadMusicVolume() {
  const raw = readPreference('musicVolume');
  if (raw === null) return 1;
  return clampStoredVolume(raw);
}

function loadBrowserVolume() {
  const raw = readPreference('browserVolume');
  if (raw === null) return 1;
  return clampStoredVolume(raw);
}

async function saveMusicVolume(volume) {
  const normalized = clampStoredVolume(volume);
  await persistPreference('musicVolume', String(normalized),
    error => `Не удалось сохранить громкость музыки: ${error.message}`);
  return normalized;
}

async function saveBrowserVolume(volume) {
  const normalized = clampStoredVolume(volume);
  await persistPreference('browserVolume', String(normalized),
    error => `Не удалось сохранить громкость браузера: ${error.message}`);
  return normalized;
}

async function saveUiLanguage(language) {
  const normalized = String(language || '').toLowerCase();
  if (!['ru', 'en'].includes(normalized)) throw new Error('Поддерживаются только русский и английский языки.');
  await persistPreference('language', normalized,
    error => `Не удалось сохранить язык интерфейса: ${error.message}`);
  return normalized;
}

// --- Темы интерфейса ----------------------------------------------------------

const DEFAULT_THEME = {
  name: 'default',
  highlightStrength: 100,
  colors: {
    bg: '#000000',
    interface: '#000000',
    interface2: '#000000',
    interface3: '#161616',
    button: '#373737',
    line: '#ffffff',
    text: '#ffffff',
    highlight: '#ffffff'
  }
};

// Пикер цвета (<input type="color">) умеет только #rrggbb. Любой сохранённый
// rgba(...) из прежних версий приводим к непрозрачному hex: прозрачность
// обводок задаётся в CSS через color-mix, а не хранится в теме.
function normalizeThemeColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const input = value.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(input);
  if (hex) {
    let digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      digits = digits.slice(0, 3).split('').map(ch => ch + ch).join('');
    } else if (digits.length === 6 || digits.length === 8) {
      digits = digits.slice(0, 6);
    } else {
      return fallback;
    }
    return `#${digits.toLowerCase()}`;
  }
  const rgb = /^rgba?\(\s*([^)]+)\)$/i.exec(input);
  if (!rgb) return fallback;
  const parts = rgb[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return fallback;
  const channels = parts.slice(0, 3).map(part => {
    const number = parseFloat(part);
    if (!Number.isFinite(number)) return NaN;
    return part.endsWith('%') ? Math.round(number * 2.55) : Math.round(number);
  });
  if (channels.some(number => !Number.isFinite(number))) return fallback;
  return `#${channels.map(number => Math.min(255, Math.max(0, number)).toString(16).padStart(2, '0')).join('')}`;
}

function normalizeThemeStrength(value) {
  const strength = Number(value);
  if (!Number.isFinite(strength)) return DEFAULT_THEME.highlightStrength;
  return Math.min(100, Math.max(0, Math.round(strength)));
}

function normalizeTheme(theme) {
  if (!theme || typeof theme !== 'object') {
    return {
      name: DEFAULT_THEME.name,
      highlightStrength: DEFAULT_THEME.highlightStrength,
      colors: { ...DEFAULT_THEME.colors }
    };
  }
  const colors = { ...DEFAULT_THEME.colors, ...(theme.colors || {}) };
  return {
    name: typeof theme.name === 'string' && theme.name.trim() ? theme.name.trim() : DEFAULT_THEME.name,
    highlightStrength: normalizeThemeStrength(theme.highlightStrength),
    colors: {
      bg: normalizeThemeColor(colors.bg, DEFAULT_THEME.colors.bg),
      interface: normalizeThemeColor(colors.interface, DEFAULT_THEME.colors.interface),
      interface2: normalizeThemeColor(colors.interface2, DEFAULT_THEME.colors.interface2),
      interface3: normalizeThemeColor(colors.interface3, DEFAULT_THEME.colors.interface3),
      button: normalizeThemeColor(colors.button, DEFAULT_THEME.colors.button),
      line: normalizeThemeColor(colors.line, DEFAULT_THEME.colors.line),
      text: normalizeThemeColor(colors.text, DEFAULT_THEME.colors.text),
      highlight: normalizeThemeColor(colors.highlight, DEFAULT_THEME.colors.highlight)
    }
  };
}

function loadTheme() {
  const raw = readPreference('uiTheme');
  if (raw === null) return null;
  const text = String(raw || '');
  if (!text) return null;
  try {
    return normalizeTheme(JSON.parse(text));
  } catch {
    return null;
  }
}

async function saveTheme(theme) {
  const normalized = normalizeTheme(theme);
  await persistPreference('uiTheme', JSON.stringify(normalized),
    error => `Не удалось сохранить тему интерфейса: ${error.message}`);
  return normalized;
}

// --- Состояние сессии между перезапусками ---
// Геометрия окна живёт в app_preferences как JSON. Нормализация здесь же:
// битое или чужое значение не должно ронять приложение при старте.

function parseStoredJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeWindowBounds(raw) {
  let source = raw;
  if (typeof source === 'string') source = parseStoredJson(source);
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const read = value => (Number.isFinite(Number(value)) ? Number(value) : null);
  const bounds = {
    x: read(source.x),
    y: read(source.y),
    width: read(source.width),
    height: read(source.height)
  };
  if (Object.values(bounds).some(value => value === null)) return null;
  if (bounds.width <= 0 || bounds.height <= 0) return null;
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
    maximized: Boolean(source.maximized)
  };
}

function loadWindowBounds() {
  const raw = readPreference('windowBounds');
  return normalizeWindowBounds(raw === null ? null : raw);
}

async function saveWindowBounds(bounds) {
  const normalized = normalizeWindowBounds(bounds);
  if (!normalized) return null;
  await persistPreference('windowBounds', JSON.stringify(normalized),
    error => `Не удалось сохранить геометрию окна: ${error.message}`);
  return normalized;
}

module.exports = {
  loadUiLanguage,
  saveUiLanguage,
  loadMusicVolume,
  saveMusicVolume,
  loadBrowserVolume,
  saveBrowserVolume,
  loadTheme,
  saveTheme,
  loadWindowBounds,
  saveWindowBounds
};