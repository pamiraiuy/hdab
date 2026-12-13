'use strict';
// Интерфейс подключения к Discord: выбор сервера/канала, подключение, отключение,
// обнаружение гильдий и каналов, отображение статусов. Работает как classic
// script в браузере (window.hdabRendererDiscord) и как CommonJS для тестов.
// DOM, мост и локализация приходят зависимостями — глобальные document/window.hdab
// модуль не читает.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.hdabRendererDiscord = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createDiscord(options) {
    const {
      documentRef,
      bridge,
      t,
      i18n,
      // DOM элементы (все опциональны для тестов)
      botTokenInput,
      guildSelect,
      channelSelect,
      discoverGuildsButton,
      automaticPicker,
      manualIds,
      guildIdInput,
      channelIdInput,
      connectButton,
      disconnectButton,
      discordMessage,
      discoveryStatus,
      statusDot,
      connectionLabel,
      // Колбэки от внешнего renderer
      onConnectionStatusChange,
      onMessageChange,
      onModeChange,
      // Получение текущей громкости браузера не нужно здесь
    } = options;

    // Внутреннее состояние модуля
    let discordStatus = 'disconnected';
    let savedDiscordTokenExists = false;
    let discordUiOperation = 0;
    let discordMessageState = { kind: 'raw', raw: '' };
    let discoveredGuilds = [];
    let discoveryPending = false;
    let discoveryStatusState = { kind: 'empty' };
    let discordConnectionMode = 'auto';
    let discordDiscoveryRevision = 0;

    // --- Публичные геттеры состояния ---
    function getStatus() { return discordStatus; }
    function getSavedTokenExists() { return savedDiscordTokenExists; }
    function getDiscoveredGuilds() { return discoveredGuilds; }
    function getConnectionMode() { return discordConnectionMode; }

    // --- Рендер статусов ---
    function setConnectionStatus(status, rawMessage = '') {
      discordStatus = status || 'disconnected';
      if (statusDot) {
        const colors = {
          connected: '#55d69a',
          connecting: '#d8a44b',
          authenticating: '#d8a44b',
          joining: '#d8a44b',
          error: '#d96b78',
          disconnected: '#777'
        };
        const labels = {
          connected: 'statusConnected',
          connecting: 'statusConnecting',
          authenticating: 'statusAuthenticating',
          joining: 'statusJoining',
          error: 'statusError',
          disconnected: 'statusDisconnected'
        };
        statusDot.style.background = colors[discordStatus] || colors.disconnected;
        if (connectionLabel) connectionLabel.textContent = t(labels[discordStatus] || labels.disconnected);
      }
      if (rawMessage) setDiscordMessageRaw(rawMessage);
      if (onConnectionStatusChange) onConnectionStatusChange(discordStatus);
    }

    function setDiscordMessageKey(key, args = {}) {
      discordMessageState = { kind: 'key', key, args };
      if (discordMessage) discordMessage.textContent = t(key, args);
      if (onMessageChange) onMessageChange({ kind: 'key', key, args });
    }

    function setDiscordMessageRaw(raw) {
      discordMessageState = { kind: 'raw', raw: String(raw || '') };
      if (discordMessage) discordMessage.textContent = i18n.runtimeMessage(raw);
      if (onMessageChange) onMessageChange({ kind: 'raw', raw: discordMessageState.raw });
    }

    function setDiscoveryStatusKey(key, args = {}) {
      discoveryStatusState = { kind: 'key', key, args };
      renderDiscoveryStatus();
    }

    function setDiscoveryStatusRaw(raw) {
      discoveryStatusState = { kind: 'raw', raw: String(raw || '') };
      renderDiscoveryStatus();
    }

    function renderDiscoveryStatus() {
      if (!discoveryStatus) return;
      if (discoveryStatusState.kind === 'key') {
        discoveryStatus.textContent = t(discoveryStatusState.key, discoveryStatusState.args);
      } else if (discoveryStatusState.kind === 'raw') {
        discoveryStatus.textContent = i18n.runtimeMessage(discoveryStatusState.raw);
      } else {
        discoveryStatus.textContent = t('discoveryNotLoaded');
      }
    }

    // --- Режим подключения ---
    function setDiscordConnectionMode(mode) {
      discordConnectionMode = mode === 'manual' ? 'manual' : 'auto';
      const manual = discordConnectionMode === 'manual';
      if (manualIds) manualIds.classList.toggle('hidden', !manual);
      if (automaticPicker) automaticPicker.classList.toggle('hidden', manual);
      for (const value of ['auto', 'manual']) {
        const button = documentRef.getElementById?.(`connection-mode-${value}`);
        if (button) {
          button.classList.toggle('active', value === discordConnectionMode);
          button.setAttribute('aria-pressed', String(value === discordConnectionMode));
        }
      }
      if (onModeChange) onModeChange(discordConnectionMode);
    }

    function discordConnectionIds() {
      if (discordConnectionMode === 'manual') {
        return {
          guildId: guildIdInput?.value.trim() || '',
          channelId: channelIdInput?.value.trim() || ''
        };
      }
      const guildId = guildSelect?.value || '';
      const channelId = channelSelect?.value || '';
      const guild = discoveredGuilds.find(entry => entry.id === guildId);
      const channel = guild?.channels.find(entry => entry.id === channelId && entry.available === true);
      return { guildId: guild?.id || '', channelId: channel?.id || '' };
    }

    // --- Рендер списков ---
    function renderChannelOptions(guild, preferredChannelId = '') {
      if (!channelSelect) return;
      channelSelect.replaceChildren();
      const placeholder = new Option(t('channelSelectPlaceholder'), '');
      placeholder.disabled = true;
      channelSelect.add(placeholder);
      if (!guild) {
        channelSelect.value = '';
        return;
      }
      const available = guild.channels.filter(channel => channel.available === true);
      for (const channel of available) {
        channelSelect.add(new Option(channel.name, channel.id));
      }
      if (!available.length) {
        const hasChannels = guild.channels.length > 0;
        const unknown = hasChannels && guild.channels.every(
          channel => (channel.unavailableReasons || []).includes('permissionsUnknown')
        );
        channelSelect.value = '';
        placeholder.textContent = unknown ? t('discoveryPermissionsUnknown') : t('channelSelectPlaceholder');
        return;
      }
      const selected = available.find(channel => channel.id === preferredChannelId) || available[0];
      channelSelect.value = selected?.id || '';
    }

    function renderGuildOptions(guilds = discoveredGuilds) {
      // Если передан новый массив гильдий, обновляем внутреннее состояние.
      // Это нужно, чтобы discordConnectionIds мог находить гильдию по id.
      if (guilds !== discoveredGuilds) {
        discoveredGuilds = guilds;
      }
      if (!guildSelect) return;
      const previousGuildId = guildSelect.value;
      const previousChannelId = channelSelect?.value || '';
      guildSelect.replaceChildren();
      const placeholder = new Option(t('guildSelectPlaceholder'), '');
      placeholder.disabled = true;
      guildSelect.add(placeholder);
      for (const guild of guilds) guildSelect.add(new Option(guild.name, guild.id));
      const selectedGuild = guilds.find(guild => guild.id === previousGuildId) || null;
      guildSelect.value = selectedGuild ? selectedGuild.id : '';
      renderChannelOptions(selectedGuild, previousChannelId);
    }

    // --- Общий рендер всей секции Discord ---
    function render() {
      if (botTokenInput) botTokenInput.placeholder = t(savedDiscordTokenExists ? 'savedTokenPlaceholder' : 'tokenPlaceholder');
      setConnectionStatus(discordStatus);
      if (discordMessageState.kind === 'key') {
        if (discordMessage) discordMessage.textContent = t(discordMessageState.key, discordMessageState.args);
      } else {
        if (discordMessage) discordMessage.textContent = i18n.runtimeMessage(discordMessageState.raw);
      }
      renderDiscoveryStatus();
      renderGuildOptions(discoveredGuilds);
    }

    // --- Загрузка каналов гильдии ---
    async function loadDiscordGuildChannels(guildId) {
      const guild = discoveredGuilds.find(entry => entry.id === guildId) || null;
      if (!guild || guild.channelsLoaded || guild.channelsPending) return;
      const revision = discordDiscoveryRevision;
      guild.channelsPending = true;
      setDiscoveryStatusKey('discoveringChannels');
      try {
        const result = await bridge.discoverDiscordChannels({
          token: botTokenInput?.value || '',
          guildId
        });
        if (revision !== discordDiscoveryRevision) return;
        if (!result?.ok) {
          if (guildSelect?.value === guildId) {
            setDiscoveryStatusRaw(result?.message || t('discordConnectFailed'));
          }
          return;
        }
        const loaded = result.guild;
        if (!loaded || String(loaded.id) !== guildId) return;
        guild.channels = Array.isArray(loaded.channels) ? loaded.channels : [];
        guild.channelsLoaded = true;
        if (guildSelect?.value === guildId) {
          const available = guild.channels.filter(channel => channel.available === true).length;
          renderChannelOptions(guild, channelSelect?.value);
          setDiscoveryStatusKey('discoveryChannelsLoaded', {
            guild: guild.name,
            channels: available
          });
        }
      } catch (error) {
        if (revision !== discordDiscoveryRevision) return;
        if (guildSelect?.value === guildId) {
          console.error('Discord channel discovery failed:', error);
          setDiscoveryStatusKey('discordDiscoveryFailed', {
            error: i18n.runtimeMessage(error.message || String(error))
          });
        }
      } finally {
        guild.channelsPending = false;
      }
    }

    // --- Обработчики событий UI ---
    function bindEvents() {
      if (guildSelect) {
        guildSelect.addEventListener('change', () => {
          const guild = discoveredGuilds.find(entry => entry.id === guildSelect.value) || null;
          renderChannelOptions(guild);
          if (guild) loadDiscordGuildChannels(guild.id);
        });
      }

      for (const mode of ['auto', 'manual']) {
        const btn = documentRef.getElementById?.(`connection-mode-${mode}`);
        if (btn) btn.addEventListener('click', () => setDiscordConnectionMode(mode));
      }

      if (botTokenInput) {
        botTokenInput.addEventListener('input', () => {
          discordDiscoveryRevision += 1;
          discoveredGuilds = [];
          renderGuildOptions();
          discoveryStatusState = { kind: 'empty' };
          renderDiscoveryStatus();
        });
      }

      if (discoverGuildsButton) {
        discoverGuildsButton.addEventListener('click', async () => {
          if (discoveryPending) return;
          const button = discoverGuildsButton;
          const revision = discordDiscoveryRevision;
          discoveryPending = true;
          button.disabled = true;
          setDiscoveryStatusKey('discoveringGuilds');
          try {
            const result = await bridge.discoverDiscordGuilds({
              token: botTokenInput?.value || '',
              includeChannels: false
            });
            if (revision !== discordDiscoveryRevision) return;
            if (!result?.ok) {
              setDiscoveryStatusRaw(result?.message || t('discordConnectFailed'));
              return;
            }
            discoveredGuilds = Array.isArray(result.guilds) ? result.guilds : [];
            renderGuildOptions(discoveredGuilds);
            if (!discoveredGuilds.length) {
              setDiscoveryStatusRaw(result.message || t('discoveryEmpty'));
              return;
            }
            setDiscoveryStatusKey('discoveryGuildsLoaded', { guilds: discoveredGuilds.length });
            const selectedGuildId = guildSelect?.value;
            if (selectedGuildId) loadDiscordGuildChannels(selectedGuildId);
          } catch (error) {
            if (revision !== discordDiscoveryRevision) return;
            console.error('Discord discovery failed:', error);
            setDiscoveryStatusKey('discordDiscoveryFailed', {
              error: i18n.runtimeMessage(error.message || String(error))
            });
          } finally {
            discoveryPending = false;
            button.disabled = false;
          }
        });
      }

      if (connectButton) {
        connectButton.addEventListener('click', async () => {
          const operation = ++discordUiOperation;
          connectButton.disabled = true;
          try {
            const ids = discordConnectionIds();
            if (!ids.guildId || !ids.channelId) {
              if (discordConnectionMode === 'auto') {
                const serversLoaded = discoveredGuilds.length > 0;
                setDiscoveryStatusKey(serversLoaded ? 'channelSelectPlaceholder' : 'discoveryNotLoaded');
                const focusId = serversLoaded ? 'channel-select' : 'discover-guilds';
                documentRef.getElementById?.(focusId)?.focus?.();
              } else {
                setDiscordMessageKey('fillServerChannel');
              }
              return;
            }
            const result = await bridge.connectDiscord({
              connectionMode: discordConnectionMode,
              token: botTokenInput?.value || '',
              ...ids
            });
            if (operation !== discordUiOperation || result.cancelled) return;
            if (result.saved) {
              savedDiscordTokenExists = true;
              if (botTokenInput) {
                botTokenInput.value = '';
                botTokenInput.placeholder = t('savedTokenPlaceholder');
              }
            }
            if (result.ok) {
              setConnectionStatus('connected');
              if (result.code === 'connectedButNotSaved') {
                setDiscordMessageKey(result.code, result.args || {});
              } else {
                setDiscordMessageRaw('');
              }
            } else {
              setConnectionStatus('error');
              if (result.code && result.code !== 'discordConnectFailedDetail') {
                setDiscordMessageKey(result.code, result.args || {});
              } else {
                setDiscordMessageKey('connectionFailed', {
                  error: i18n.runtimeMessage(result.message || t('discordConnectFailed'))
                });
              }
            }
          } catch (error) {
            if (operation !== discordUiOperation) return;
            console.error('Discord connection failed:', error);
            setConnectionStatus('error');
            setDiscordMessageKey('connectionFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
          } finally {
            if (operation === discordUiOperation) connectButton.disabled = false;
          }
        });
      }

      if (disconnectButton) {
        disconnectButton.addEventListener('click', async () => {
          const operation = ++discordUiOperation;
          if (connectButton) connectButton.disabled = true;
          disconnectButton.disabled = true;
          try {
            await bridge.disconnectDiscord();
            if (operation === discordUiOperation) setDiscordMessageRaw('');
          } catch (error) {
            if (operation !== discordUiOperation) return;
            console.error('Discord disconnect failed:', error);
            setDiscordMessageKey('disconnectionFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
          } finally {
            if (operation === discordUiOperation) {
              if (connectButton) connectButton.disabled = false;
              disconnectButton.disabled = false;
            }
          }
        });
      }

      // События от main-процесса
      bridge.onDiscordStatus?.(({ status, message, code, args }) => {
        setConnectionStatus(status);
        if (status === 'connected') {
          if (code !== 'connectedButNotSaved') setDiscordMessageRaw('');
          return;
        }
        if (status !== 'error') return;
        if (code) setDiscordMessageKey(code, args || {});
        else if (message) setDiscordMessageRaw(message);
      });
    }

    // --- Восстановление сохранённых настроек ---
    async function restoreDiscordSettings() {
      if (!connectButton) return;
      connectButton.disabled = true;
      try {
        const saved = await bridge.loadDiscordSettings();
        if (saved?.found && saved.ok && saved.hasToken) {
          savedDiscordTokenExists = true;
          if (botTokenInput) {
            botTokenInput.value = '';
            botTokenInput.placeholder = t('savedTokenPlaceholder');
          }
          setDiscordMessageRaw('');
        } else if (saved?.found && !saved.ok) {
          if (saved.code) setDiscordMessageKey(saved.code, {});
          else setDiscordMessageRaw(saved.message || t('profileReadFailed'));
        } else {
          if (botTokenInput) botTokenInput.placeholder = t('tokenPlaceholder');
        }
      } catch (error) {
        console.error('Unable to load saved Discord settings:', error);
        setDiscordMessageKey('settingsLoadFailed', { error: i18n.runtimeMessage(error.message || String(error)) });
      } finally {
        connectButton.disabled = false;
      }
    }

    return {
      bindEvents,
      render,
      restoreDiscordSettings,
      setConnectionStatus,
      setDiscordMessageKey,
      setDiscordMessageRaw,
      setDiscoveryStatusKey,
      setDiscoveryStatusRaw,
      setDiscordConnectionMode,
      getStatus,
      getSavedTokenExists,
      getDiscoveredGuilds,
      getConnectionMode,
      // Для тестов: доступ к внутренним функциям рендера и получения ID
      renderGuildOptions,
      renderChannelOptions,
      discordConnectionIds,
      // Для тестов: прямое управление состоянием
      _state: {
        get discordStatus() { return discordStatus; },
        get savedDiscordTokenExists() { return savedDiscordTokenExists; },
        get discoveredGuilds() { return discoveredGuilds; },
        get discoveryPending() { return discoveryPending; },
        get discoveryStatusState() { return discoveryStatusState; },
        get discordConnectionMode() { return discordConnectionMode; },
        get discordDiscoveryRevision() { return discordDiscoveryRevision; },
        get discordUiOperation() { return discordUiOperation; },
        get discordMessageState() { return discordMessageState; }
      }
    };
  }

  return { createDiscord };
});
