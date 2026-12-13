'use strict';
// Покрывает поведение панели «Подключение Discord»: фильтрация доступных
// каналов, независимость ручного и автоматического режимов и сохранность
// значений при обновлении списков.
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const { createDiscord } = require(path.join(root, 'src/renderer-discord.js'));

const guilds = [{ id: 'guild', name: 'Guild', channels: [
  { id: 'blocked', name: 'Blocked', available: false },
  { id: 'unknown', name: 'Unknown' },
  { id: 'voice', name: 'Voice', available: true },
  { id: 'other', name: 'Other', available: true }
] }];

function harness() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', options: [], attributes: {}, hiddenClasses: new Set(),
      listeners: new Map(),
      classList: { toggle(name, enabled) { element(id).hiddenClasses[enabled ? 'add' : 'delete'](name); } },
      setAttribute(name, value) { this.attributes[name] = value; },
      replaceChildren() { this.options = []; this.value = ''; },
      add(option) { this.options.push(option); },
      focus() {},
      disabled: false,
      addEventListener(type, handler) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(handler);
      },
      emit(type, event = {}) {
        for (const handler of [...(this.listeners.get(type) || [])]) handler(event);
      }
    });
    return elements.get(id);
  }
  // Элементы, которые модуль ожидает
  element('guild-id').value = 'manual-guild';
  element('channel-id').value = 'manual-channel';
  element('connection-mode-auto').attributes = { 'aria-pressed': 'true' };
  element('connection-mode-manual').attributes = { 'aria-pressed': 'false' };

  const bridge = {
    loadDiscordSettings: async () => ({ found: false }),
    discoverDiscordGuilds: async () => ({ ok: true, guilds: [] }),
    discoverDiscordChannels: async () => ({ ok: true, guild: { channels: [] } }),
    connectDiscord: async () => ({ ok: true, cancelled: false }),
    disconnectDiscord: async () => ({ ok: true }),
    onDiscordStatus: () => {}
  };

  const t = key => key;
  const i18n = { runtimeMessage: message => message };
  // Node не имеет встроенного HTMLOptionElement; модуль использует new Option().
  const previousOption = globalThis.Option;
  globalThis.Option = function Option(text, value) { this.text = text; this.value = value; };

  const discord = createDiscord({
    documentRef: { getElementById: element },
    bridge,
    t,
    i18n,
    botTokenInput: element('bot-token'),
    guildSelect: element('guild-select'),
    channelSelect: element('channel-select'),
    discoverGuildsButton: element('discover-guilds'),
    connectionModeAuto: element('connection-mode-auto'),
    connectionModeManual: element('connection-mode-manual'),
    automaticPicker: element('automatic-picker'),
    manualIds: element('manual-ids'),
    guildIdInput: element('guild-id'),
    channelIdInput: element('channel-id'),
    connectButton: element('connect'),
    disconnectButton: element('disconnect'),
    discordMessage: element('discord-message'),
    discoveryStatus: element('discovery-status'),
    statusDot: element('status-dot'),
    connectionLabel: element('connection-label'),
    onConnectionStatusChange: () => {},
    onMessageChange: () => {},
    onModeChange: () => {}
  });

  discord.bindEvents();

  return {
    discord,
    element,
    guilds,
    restoreGlobalOption() {
      if (previousOption === undefined) delete globalThis.Option;
      else globalThis.Option = previousOption;
    }
  };
}

test('Discord picker: available channels only, independent modes, saved reconnect and refresh preservation', t => {
  const h = harness();
  t.after(h.restoreGlobalOption);
  const { discord, element, guilds } = h;

  // Auto mode: only available channels in dropdown. Select the guild first.
  element('guild-select').value = 'guild';
  discord.renderGuildOptions(guilds);
  assert.deepEqual(element('channel-select').options.map(o => o.value), ['', 'voice', 'other']);

  element('channel-select').value = 'other';
  discord.renderGuildOptions(guilds);
  assert.equal(element('channel-select').value, 'other');

  // Manual mode reads its own IDs and hides the automatic picker.
  discord.setDiscordConnectionMode('manual');
  assert.equal(element('automatic-picker').hiddenClasses.has('hidden'), true);
  assert.equal(element('connection-mode-manual').attributes['aria-pressed'], 'true');

  const ids = discord.discordConnectionIds();
  assert.equal(ids.guildId, 'manual-guild');
  assert.equal(ids.channelId, 'manual-channel');

  // Switch back to automatic mode without losing the picker selection.
  discord.setDiscordConnectionMode('auto');
  assert.equal(discord.discordConnectionIds().guildId, 'guild');
  assert.equal(discord.discordConnectionIds().channelId, 'other');

  // Unavailable channels cannot supply connection IDs.
  element('channel-select').value = 'blocked';
  assert.equal(discord.discordConnectionIds().channelId, '');

  // Removing available channels clears the selection.
  discord.renderGuildOptions([{ ...guilds[0], channels: [guilds[0].channels[0]] }]);
  assert.equal(element('channel-select').value, '');

  // An empty guild list cannot provide automatic IDs.
  discord.renderGuildOptions([]);
  assert.equal(discord.discordConnectionIds().guildId, '');
  assert.equal(discord.discordConnectionIds().channelId, '');

  // Manual values remain independent from automatic selections.
  discord.setDiscordConnectionMode('manual');
  assert.equal(discord.discordConnectionIds().guildId, 'manual-guild');
  assert.equal(discord.discordConnectionIds().channelId, 'manual-channel');

});