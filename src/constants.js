/**
 * Общие константы приложения.
 * Main-процесс и домены используют один источник, чтобы схема, формат кадра
 * и адрес окна захвата не разошлись.
 */

// Формат PCM, который окно захвата отдаёт в кодер.
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const OPUS_FRAME_SAMPLES = 960; // 20 ms at 48 kHz, per channel
const PCM_FRAME_BYTES = OPUS_FRAME_SAMPLES * CHANNELS * 2; // stereo s16le
// Kenku FM tolerance: a late packet only becomes a silence packet after 3000
// missed frames (~60 s), so scheduler hiccups never cut the stream short.
const OPUS_MAX_MISSED_FRAMES = 3000;

// Восстановление Opus-конвейера: бюджет ПОСЛЕДОВАТЕЛЬНЫХ неудач (успешное
// восстановление его обнуляет) и сообщение о кике/переносе — общие для
// main-процесса и домена голоса.
const MAX_OPUS_RECOVERY_ATTEMPTS = 3;
// Кик и перенос показываются одинаково: целевого канала не отслеживаем.
const BOT_REMOVED_FROM_CHANNEL_MESSAGE = 'Бот был отключён/перемещен из голосового канала. Трансляция остановлена.';

// Загрузка списка серверов для панели настроек: общая для домена Discord.
const DISCORD_DISCOVERY_TIMEOUT_MS = 20_000;

// Таймауты фаз подключения: они перевзводятся на каждом этапе, поэтому
// живут в одном месте с фазой, которую ограничивают.
const DISCORD_AUTH_TIMEOUT_MS = 20_000;
const DISCORD_LOOKUP_TIMEOUT_MS = 20_000;
const DISCORD_VOICE_JOIN_TIMEOUT_MS = 20_000;

// REST-опции Discord-клиента (подключение и загрузка списка серверов).
// retries обязан быть больше нуля: после перезапуска сети сокет из пула
// undici остаётся мёртвым, и первый запрос падает с ECONNRESET. @discordjs/rest
// ретраит только ECONNRESET/AbortError (и 5xx/429), но лишь пока retries > 0 —
// с retries: 0 запрос отклонялся с первой попытки, и после восстановления
// интернета ни загрузка серверов, ни подключение не работали. 401 (неверный
// токен) ретраю не подлежит, поэтому fail-fast для плохого токена сохраняется.
const DISCORD_REST_OPTIONS = { timeout: 15_000, retries: 3 };

// Схема окна-микшера: отдельный secure origin, чтобы политика разрешений
// Chromium могла опознать его даже с пустым WebContents.
const CAPTURE_SCHEME = 'hdab-capture';
const CAPTURE_HOST = 'internal';
const CAPTURE_URL = `${CAPTURE_SCHEME}://${CAPTURE_HOST}/capture.html`;

module.exports = {
  SAMPLE_RATE,
  CHANNELS,
  OPUS_FRAME_SAMPLES,
  PCM_FRAME_BYTES,
  OPUS_MAX_MISSED_FRAMES,
  MAX_OPUS_RECOVERY_ATTEMPTS,
  BOT_REMOVED_FROM_CHANNEL_MESSAGE,
  DISCORD_DISCOVERY_TIMEOUT_MS,
  DISCORD_AUTH_TIMEOUT_MS,
  DISCORD_LOOKUP_TIMEOUT_MS,
  DISCORD_VOICE_JOIN_TIMEOUT_MS,
  DISCORD_REST_OPTIONS,
  CAPTURE_SCHEME,
  CAPTURE_HOST,
  CAPTURE_URL
};