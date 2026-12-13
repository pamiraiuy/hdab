// Чистые помощники renderer: без DOM, без window.hdab и без состояния.
// Модуль намеренно не зависит от Electron, поэтому его логику можно
// проверять напрямую в Node, не собирая песочницу с DOM.
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.hdabRendererCore = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  // Следующий индекс для «дальше» (и автоперехода). -1 — список кончился и
  // повторять нечего.
  function nextTrackIndex(current, length, options = {}) {
    const { shuffle = false, repeat = 'off', random = Math.random } = options;
    if (length <= 0) return -1;
    if (current < 0) return 0;
    if (shuffle && length > 1) {
      // Ровно одно смещение вперёд на 1..length-1: гарантированно другой трек,
      // без цикла «пока не выпадет отличный от текущего».
      const offset = 1 + Math.floor(random() * (length - 1));
      return (current + offset) % length;
    }
    if (current + 1 < length) return current + 1;
    return repeat === 'all' ? 0 : -1;
  }

  function prevTrackIndex(current, length, repeat = 'off') {
    if (length <= 0) return -1;
    if (current > 0) return current - 1;
    return repeat === 'all' ? length - 1 : 0;
  }

  function fmt(seconds) {
    if (!Number.isFinite(seconds)) return '0:00';
    return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[character]));
  }

  function toFileUrl(filePath) {
    const normalized = String(filePath).replace(/\\/g, '/');
    const windowsPath = /^[a-zA-Z]:\//.test(normalized);
    const absolute = windowsPath || normalized.startsWith('/') ? normalized : `/${normalized}`;
    const encoded = absolute.split('/').map((part, index) => {
      if (index === 0) return part;                 // "" на POSIX, "C:" на Windows
      if (index === 1 && windowsPath) return part;  // буква диска остаётся как есть
      return encodeURIComponent(part);
    }).join('/');
    return windowsPath ? `file:///${encoded}` : `file://${encoded}`;
  }

  // Ползунки громкости независимы: «Музыка» — это элемент <audio> локального
  // плеера, «Браузер» — gain браузерных источников в скрытом микшере.
  function clampVolume(rawValue, fallback) {
    const number = Number(rawValue);
    return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
  }

  // Колесо мыши над полем громкости: один щелчок — 1%. Шаг фиксированный, а не
  // пропорциональный deltaY: у разных мышей и тачпадов дельта отличается в
  // разы, и «плавная» прокрутка уводила бы громкость на десятки процентов.
  const VOLUME_WHEEL_STEP = 0.01;
  function volumeAfterWheel(rawValue, deltaY) {
    const current = clampVolume(rawValue, NaN);
    const delta = Number(deltaY);
    if (!Number.isFinite(current) || !Number.isFinite(delta) || delta === 0) return null;
    const next = current + (delta < 0 ? VOLUME_WHEEL_STEP : -VOLUME_WHEEL_STEP);
    // Округление до процента: 0.07 + 0.01 даёт 0.07999999999999999, и подпись
    // «8%» разошлась бы со значением, уходящим в базу.
    return Math.round(Math.min(1, Math.max(0, next)) * 100) / 100;
  }

  // Глобальные горячие клавиши плеера: Space — play/pause, ←/→ — перемотка
  // на 5 секунд, Shift+←/→ — на 30 секунд, Ctrl+←/→ — предыдущий/следующий
  // трек. Громкость намеренно настраивается колесом мыши (владельцу так
  // удобнее), поэтому ↑/↓ в горячие клавиши не входят.
  const SHORTCUT_SEEK_STEP_SECONDS = 5;
  const SHORTCUT_SEEK_FAST_STEP_SECONDS = 30;

  // Поля формы сохраняют нативную клавиатуру (стрелки в ползунке, ввод текста),
  // поэтому глобальные сокращены поверх них не срабатывают.
  function isFormControlTarget(target) {
    if (!target) return false;
    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
    return target.isContentEditable === true;
  }

  // Принимает событие, похожее на KeyboardEvent: { key, shiftKey, ctrlKey,
  // metaKey, altKey, target }. Возвращает null либо
  // { action: 'toggle' | 'seek' | 'prev' | 'next', seconds? }.
  function resolvePlaybackShortcut(event) {
    if (!event || typeof event.key !== 'string') return null;
    if (event.metaKey || event.altKey) return null;
    if (isFormControlTarget(event.target)) return null;
    if (event.key === ' ' && !event.ctrlKey) return { action: 'toggle' };
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const sign = event.key === 'ArrowLeft' ? -1 : 1;
      if (event.ctrlKey) return { action: sign < 0 ? 'prev' : 'next' };
      const step = event.shiftKey ? SHORTCUT_SEEK_FAST_STEP_SECONDS : SHORTCUT_SEEK_STEP_SECONDS;
      return { action: 'seek', seconds: sign * step };
    }
    return null;
  }

  // Запись громкости в SQLite — самая дорогая часть: каждая мутация
  // экспортирует всю базу. input приходит на каждый шаг ползунка, поэтому
  // звук обновляется сразу, а запись ждёт короткую паузу. flush сохраняет
  // последнее значение немедленно (change/pagehide/beforeunload).
  const VOLUME_SAVE_DELAY_MS = 250;
  function createVolumeSaver(save, options = {}) {
    const delay = Number.isFinite(options.delay) ? options.delay : VOLUME_SAVE_DELAY_MS;
    const reportError = typeof options.onError === 'function'
      ? options.onError
      : error => { console.error('Unable to persist audio volume:', error); };
    let timer = null;
    let pendingValue = null;

    const persist = () => {
      if (pendingValue === null) return Promise.resolve();
      const value = pendingValue;
      pendingValue = null;
      return Promise.resolve()
        .then(() => save(value))
        .catch(reportError);
    };

    return {
      schedule(value) {
        pendingValue = value;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          persist();
        }, delay);
      },
      flush() {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        return persist();
      }
    };
  }

  // Тема: значения приходят из сохранённой палитры или полей настроек, поэтому
  // всё неподходящее безопасно заменяется значением по умолчанию.
  const THEME_DEFAULTS = Object.freeze({
    bg: '#000000',
    interface: '#000000',
    interface2: '#000000',
    interface3: '#161616',
    button: '#373737',
    line: '#ffffff',
    text: '#ffffff',
    highlight: '#ffffff'
  });
  const THEME_DEFAULT_HIGHLIGHT_STRENGTH = 100;

  function themeColor(value, fallback) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : fallback;
  }

  function themeMix(color, percent, other) {
    return `color-mix(in srgb, ${color} ${percent}%, ${other})`;
  }

  function themeAlpha(color, percent) {
    return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
  }

  // Яркость подсветки — 0…100. Число приходит из ползунка или из сохранённой
  // темы; всё, что вне диапазона, безопасно прижимается к краям.
  function themeStrength(value) {
    const strength = Number(value);
    if (!Number.isFinite(strength)) return THEME_DEFAULT_HIGHLIGHT_STRENGTH;
    return Math.min(100, Math.max(0, Math.round(strength)));
  }

  // Яркость по YIQ: светлый фон требует светлой нативной схемы (скроллбары,
  // селекты, пикеры), иначе они остаются тёмными внутри светлой темы.
  function themeColorScheme(hex) {
    const match = /^#([0-9a-f]{6})$/i.exec(hex);
    if (!match) return null;
    const value = parseInt(match[1], 16);
    const r = (value >> 16) & 255;
    const g = (value >> 8) & 255;
    const b = value & 255;
    return (r * 299 + g * 587 + b * 114) / 1000 > 140 ? 'light' : 'dark';
  }

  const PLATFORM_LABELS = Object.freeze({
    win32: 'Windows',
    darwin: 'macOS',
    linux: 'Linux'
  });

  // Версия приложения приходит из package.json через main-процесс: разметка
  // держит только понятное значение до ответа. Никаких вычислений от источника
  // сборки — версию меняет владелец проекта явно, под релиз.
  function formatAppVersion(info) {
    const version = String(info?.version || '').trim();
    const platform = PLATFORM_LABELS[info?.platform] || String(info?.platform || '').trim();
    return [version, platform].filter(Boolean).join(' · ');
  }

  return {
    nextTrackIndex,
    prevTrackIndex,
    fmt,
    escapeHtml,
    toFileUrl,
    clampVolume,
    VOLUME_WHEEL_STEP,
    volumeAfterWheel,
    SHORTCUT_SEEK_STEP_SECONDS,
    SHORTCUT_SEEK_FAST_STEP_SECONDS,
    isFormControlTarget,
    resolvePlaybackShortcut,
    VOLUME_SAVE_DELAY_MS,
    createVolumeSaver,
    THEME_DEFAULTS,
    THEME_DEFAULT_HIGHLIGHT_STRENGTH,
    themeColor,
    themeMix,
    themeAlpha,
    themeStrength,
    themeColorScheme,
    PLATFORM_LABELS,
    formatAppVersion
  };
});
