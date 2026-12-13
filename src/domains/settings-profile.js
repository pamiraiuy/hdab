/**
 * Профиль Discord домена настроек.
 *
 * Токен шифруется Windows safeStorage (ключ лежит в Local State папки
 * userData): прежний ключ подхватывается один раз после переименования
 * приложения, а если основной шифртекст не читается — профиль восстанавливается
 * из резервной SQLite-базы без отката библиотеки.
 */

const { app, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { discordConnectError } = require('./errors.js');
const {
  getDb,
  getSettingsDbPath,
  createDatabase,
  restoreDatabase,
  databaseIntegrityCheck,
  serializeSettingsMutation,
  writeSettingsDatabase
} = require('./settings-db.js');

const LEGACY_SAFE_STORAGE_PROFILE_NAMES = ['soundbridge-mvp', 'Hjvfy Discord Audio Bot', 'SoundBridge'];

// safeStorage держит ключ шифрования в файле Local State внутри папки userData.
// После переименования приложения эта папка сменилась, поэтому токены, сохранённые
// прежней версией, перестали расшифровываться. Один раз подхватываем старый ключ.
function adoptLegacySafeStorageKey() {
  try {
    const userDataDirectory = app.getPath('userData');
    const localStatePath = path.join(userDataDirectory, 'Local State');
    if (fs.existsSync(localStatePath)) return false;

    for (const legacyName of LEGACY_SAFE_STORAGE_PROFILE_NAMES) {
      const legacyPath = path.join(app.getPath('appData'), legacyName, 'Local State');
      if (!fs.existsSync(legacyPath)) continue;
      fs.mkdirSync(userDataDirectory, { recursive: true });
      fs.copyFileSync(legacyPath, localStatePath);
      console.info(`Reused the safe storage key from the previous profile ${legacyPath}.`);
      return true;
    }
  } catch (error) {
    console.warn('Could not reuse the previous safe storage key:', error);
  }
  return false;
}

function describeTokenReadFailure(primaryMessage, backupMessage) {
  const bothDecryptFailed = /decrypt/i.test(`${primaryMessage} ${backupMessage}`);
  if (bothDecryptFailed) {
    return 'Сохранённый токен зашифрован прежней версией приложения или другим профилем Windows и больше не читается. ' +
      'Вставь токен бота заново и нажми «Подключить бота» — он сохранится с новым ключом.';
  }
  return `Не удалось прочитать сохранённый токен. Основная запись: ${primaryMessage}; резервная копия: ${backupMessage}`;
}

function selectDiscordProfile(database = getDb()) {
  if (!database) throw new Error('База настроек не готова.');
  const rows = database.exec(
    'SELECT token_ciphertext, guild_id, voice_channel_id FROM discord_profile WHERE id = 1'
  );
  if (!rows.length || !rows[0].values.length) return null;
  const [tokenCiphertext, guildId, channelId] = rows[0].values[0];
  let guildName = '';
  let channelName = '';
  let botTag = '';
  try {
    // A backup database may still have the v3 table without display names.
    const labels = database.exec('SELECT guild_name, channel_name, bot_tag FROM discord_profile WHERE id = 1');
    if (labels?.[0]?.values?.[0]) [guildName, channelName, botTag] = labels[0].values[0];
  } catch {}
  return { tokenCiphertext, guildId, channelId, guildName, channelName, botTag };
}

async function saveDiscordProfile({
  token,
  guildId,
  channelId,
  guildName = '',
  channelName = '',
  botTag = ''
}) {
  return serializeSettingsMutation(async () => {
  const cleanToken = String(token || '').trim();
  const cleanGuildId = String(guildId || '').trim();
  const cleanChannelId = String(channelId || '').trim();
  // Обязателен только токен: после успешной загрузки серверов профиль пишется
  // без сервера и канала — ID в базу не попадают вовсе.
  if (!cleanToken) {
    throw discordConnectError('profileEmptyData', 'Нельзя сохранить пустые данные подключения.');
  }
  const cleanGuildName = String(guildName || '').trim().slice(0, 200);
  const cleanChannelName = String(channelName || '').trim().slice(0, 200);
  const cleanBotTag = String(botTag || '').trim().slice(0, 200);

  const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
  if (!encryptionAvailable) {
    throw discordConnectError('secureStorageSaveUnavailable', 'Windows не предоставила безопасное хранилище. Токен не сохранён; открытым текстом он не записывается.');
  }

  const encryptedToken = await safeStorage.encryptStringAsync(cleanToken);
  const previousDatabase = Buffer.from(getDb().export());
  getDb().run(`
    INSERT INTO discord_profile (
      id, token_ciphertext, guild_id, voice_channel_id, guild_name, channel_name, bot_tag, updated_at
    )
    VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      token_ciphertext = excluded.token_ciphertext,
      guild_id = excluded.guild_id,
      voice_channel_id = excluded.voice_channel_id,
      guild_name = excluded.guild_name,
      channel_name = excluded.channel_name,
      bot_tag = excluded.bot_tag,
      updated_at = excluded.updated_at
  `, [
    encryptedToken.toString('base64'),
    cleanGuildId,
    cleanChannelId,
    cleanGuildName,
    cleanChannelName,
    cleanBotTag,
    new Date().toISOString()
  ]);

  try {
    await writeSettingsDatabase();
  } catch (error) {
    restoreDatabase(previousDatabase);
    throw discordConnectError(
      'secureProfileSaveFailed',
      `Не удалось безопасно сохранить параметры. Предыдущая запись сохранена: ${error.message}`,
      { error: error.message }
    );
  }
  });
}

async function loadDiscordProfile() {
  let profile = selectDiscordProfile();
  if (!profile) return { ok: true, found: false };

  const encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
  if (!encryptionAvailable) {
    return {
      ok: false,
      found: true,
      guildId: profile.guildId,
      channelId: profile.channelId,
      message: 'Windows пока не предоставила доступ к безопасному хранилищу. Сохранённые данные не изменены.'
    };
  }

  const encryptedToken = Buffer.from(profile.tokenCiphertext, 'base64');
  let decrypted;
  let needsReEncrypt = false;
  try {
    decrypted = await safeStorage.decryptStringAsync(encryptedToken);
    if (decrypted?.shouldReEncrypt) {
      // Electron requests a second decrypt operation after key rotation. Save
      // the resulting plaintext again so SQLite receives fresh ciphertext.
      needsReEncrypt = true;
      decrypted = await safeStorage.decryptStringAsync(encryptedToken);
    }
    if (typeof decrypted?.result !== 'string' || !decrypted.result) {
      throw discordConnectError('tokenDecryptFailed', 'Windows не вернула расшифрованный токен.');
    }
  } catch (primaryError) {
    if (/temporarily unavailable/i.test(String(primaryError?.message || primaryError))) {
      throw discordConnectError('secureStorageTemporarilyUnavailable', 'Безопасное хранилище Windows временно недоступно. Повторите запуск позже; база не изменена.');
    }
    const backupPath = `${getSettingsDbPath()}.bak`;
    if (!fs.existsSync(backupPath)) {
      throw discordConnectError('backupDatabaseMissing', 'Резервная копия базы настроек отсутствует.');
    }

    let backupDatabase = null;
    try {
      const backupBytes = await fs.promises.readFile(backupPath);
      backupDatabase = createDatabase(backupBytes);
      if (!databaseIntegrityCheck(backupDatabase)) {
        throw discordConnectError('backupIntegrityFailed', 'Резервная SQLite-база не прошла проверку целостности.');
      }
      const backupProfile = selectDiscordProfile(backupDatabase);
      if (!backupProfile) {
        throw discordConnectError('backupProfileMissing', 'В резервной базе нет сохранённого Discord-профиля.');
      }

      const backupCiphertext = Buffer.from(backupProfile.tokenCiphertext, 'base64');
      let backupDecrypted = await safeStorage.decryptStringAsync(backupCiphertext);
      if (backupDecrypted?.shouldReEncrypt) {
        backupDecrypted = await safeStorage.decryptStringAsync(backupCiphertext);
      }
      if (typeof backupDecrypted?.result !== 'string' || !backupDecrypted.result) {
        throw discordConnectError('backupTokenDecryptFailed', 'Резервный токен также не удалось расшифровать.');
      }

      // Restore only the Discord row. Replacing the complete database with an
      // older backup could roll back newer library imports or deletions.
      const refreshedCiphertext = await safeStorage.encryptStringAsync(backupDecrypted.result);
      await serializeSettingsMutation(async () => {
        const previousDatabase = Buffer.from(getDb().export());
        getDb().run(`
          INSERT INTO discord_profile (
            id, token_ciphertext, guild_id, voice_channel_id, guild_name, channel_name, bot_tag, updated_at
          )
          VALUES (1, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            token_ciphertext = excluded.token_ciphertext,
            guild_id = excluded.guild_id,
            voice_channel_id = excluded.voice_channel_id,
            guild_name = excluded.guild_name,
            channel_name = excluded.channel_name,
            bot_tag = excluded.bot_tag,
            updated_at = excluded.updated_at
        `, [
          refreshedCiphertext.toString('base64'),
          backupProfile.guildId,
          backupProfile.channelId,
          backupProfile.guildName,
          backupProfile.channelName,
          backupProfile.botTag,
          new Date().toISOString()
        ]);
        try {
          await writeSettingsDatabase();
        } catch (restoreError) {
          restoreDatabase(previousDatabase);
          throw restoreError;
        }
      });
      profile = backupProfile;
      decrypted = { result: backupDecrypted.result, shouldReEncrypt: false };
      console.warn('Discord profile was recovered from the encrypted SQLite backup without rolling back library data.');
    } catch (backupError) {
      throw discordConnectError(
      'savedTokenReadFailed',
      describeTokenReadFailure(primaryError.message, backupError.message),
      { primary: primaryError.message, backup: backupError.message }
    );
    } finally {
      if (backupDatabase) backupDatabase.close();
    }
  }

  if (needsReEncrypt || decrypted.shouldReEncrypt) {
    try {
      await saveDiscordProfile({
        token: decrypted.result,
        guildId: profile.guildId,
        channelId: profile.channelId,
        guildName: profile.guildName,
        channelName: profile.channelName,
        botTag: profile.botTag
      });
    } catch (error) {
      console.warn('Could not re-encrypt the saved Discord token after key rotation:', error);
    }
  }

  return {
    ok: true,
    found: true,
    token: decrypted.result,
    guildId: profile.guildId,
    channelId: profile.channelId,
    guildName: profile.guildName,
    channelName: profile.channelName,
    botTag: profile.botTag
  };
}

module.exports = {
  adoptLegacySafeStorageKey,
  describeTokenReadFailure,
  selectDiscordProfile,
  saveDiscordProfile,
  loadDiscordProfile
};