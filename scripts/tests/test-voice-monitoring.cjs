// Мониторинг статусов голосового соединения без автоматических попыток rejoin.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

// Голосовой код живёт в domains/discord-voice.js, константы — общие.
const voiceSource = fs.readFileSync(path.join(__dirname, '../../src/domains/discord-voice.js'), 'utf8');
const constantsSource = fs.readFileSync(path.join(__dirname, '../../src/constants.js'), 'utf8');

const BOT_REMOVED_FROM_CHANNEL_MESSAGE = constantsSource
  .match(/const BOT_REMOVED_FROM_CHANNEL_MESSAGE = (.*);/)[1];

function block(start, end) {
  const from = voiceSource.indexOf(start);
  const to = voiceSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in discord-voice: ${start}`);
  return voiceSource.slice(from, to);
}

function harness() {
  const connection = new EventEmitter();
  connection.state = { status: 'signalling' };
  connection.rejoin = () => { connection.rejoins += 1; return true; };
  connection.rejoins = 0;
  connection.destroy = () => { connection.destroyed = true; };
  connection.subscribe = () => {};
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const patches = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    connection, client, console: { error() {}, warn() {} },
    VoiceConnectionStatus: { Ready: 'ready', Connecting: 'connecting', Signalling: 'signalling', Disconnected: 'disconnected', Destroyed: 'destroyed' },
    discordState: { channel: { id: 'channel', name: 'Test' } },
    publishDiscordState: patch => patches.push(patch),
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: id => { timers.delete(id); },
    entersState: async () => {},
    disposeOpusPipeline() {}
  });
  vm.runInContext(`
    let discordGeneration = 1;
    let discordClient = client;
    const BOT_REMOVED_FROM_CHANNEL_MESSAGE = ${BOT_REMOVED_FROM_CHANNEL_MESSAGE};
    ${voiceSource.slice(voiceSource.indexOf('function publishReconnecting()'), voiceSource.indexOf('let currentChannel = null;'))}
    // Аксессоры состояния сессии (API домена discord-client): нарезанный код
    // домена голоса читает поколение и клиента только через них.
    const getDiscordGeneration = () => discordGeneration;
    const getDiscordClient = () => discordClient;
    function detachDiscordClient() {}
    ${block('let currentChannel = null;', 'function onPcmFrame(')}
    ${block('function attachVoiceConnectionMonitoring(', 'function disposeOpusPipeline(')}
    voiceConnection = connection;
    currentChannel = { id: 'channel', name: 'Test' };
    attachVoiceConnectionMonitoring(connection);
    attachDiscordClientMonitoring(client, 1);
  `, context);
  return {
    connection, client, patches, timers,
    get voiceConnection() { return vm.runInContext('voiceConnection', context); },
    change(status, extra = {}) {
      const old = connection.state;
      connection.state = { status, ...extra };
      connection.emit('stateChange', old, connection.state);
    },
    fireTimer(delay, occurrence = 0) {
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.delay !== delay) continue;
        if (occurrence > 0) {
          occurrence -= 1;
          continue;
        }
        timers.delete(id);
        timer.callback();
        return;
      }
      throw new Error(`no timer with delay ${delay}; armed: ${[...timers.values()].map(t => t.delay)}`);
    }
  };
}

test('initial negotiation publishes joining and arms no recovery timers', () => {
  const h = harness();
  for (const status of ['connecting', 'signalling', 'disconnected', 'signalling']) h.change(status);
  assert.equal(h.timers.size, 0, 'no recovery timers before the first Ready');
  h.connection.emit('error', new Error('initial transport error'));
  h.client.emit('error', new Error('initial gateway error'));
  h.client.emit('shardDisconnect');
  assert.equal(h.timers.size, 0, 'gateway loss before the session is ready arms nothing either');
  h.change('ready');
  assert.equal(h.patches.at(-1).code, 'botConnected');
});

test('a post-Ready disconnect tells the user to reconnect and schedules no retries', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected');

  const notice = h.patches.at(-1);
  assert.equal(notice.phase, 'error');
  assert.match(notice.message, /подключиться снова/i);
  assert.equal(h.timers.size, 0);
  assert.equal(h.connection.rejoins, 0);
});

test('a 4014 close from Discord is never retried and fails fast', () => {
  const h = harness();
  h.change('ready');
  h.change('disconnected', { closeCode: 4014 });
  assert.equal(h.patches.at(-1).code, 'voiceLost');
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.connection.rejoins, 0, 'Discord asked not to reconnect');
  assert.equal(h.timers.size, 0);
});

test('a short transport flap may be recovered by the voice library without app retries', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.timers.size, 0);
  h.change('ready');
  assert.equal(h.patches.at(-1).code, 'botConnected');
  assert.equal(h.connection.rejoins, 0);
});

test('a long transport flap schedules no automatic retry', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  h.change('connecting');
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.timers.size, 0);
  assert.equal(h.connection.rejoins, 0);
});

test('gateway drop publishes a reconnect notice without scheduling attempts', () => {
  const h = harness();
  h.change('ready');
  h.client.emit('shardDisconnect', { code: 1006 });
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.timers.size, 0);
  h.client.emit('shardResume');
  assert.equal(h.patches.at(-1).code, 'botConnected');
});

test('invalid gateway authentication is terminal and never schedules retries', () => {
  const h = harness();
  h.change('ready');
  h.client.emit('shardDisconnect', { code: 4004 });
  assert.equal(h.timers.size, 0);
});

test('a raw socket error reports loss without scheduling retries', () => {
  const h = harness();
  h.change('ready');
  h.connection.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.timers.size, 0);
  assert.equal(h.connection.rejoins, 0);
});

test('external voice change to a kick reports termination without retry timers', () => {
  const _h = harness();
  for (const destination of [null, 'other']) {
    const inner = harness();
    inner.change('ready');
    inner.change('signalling');
    inner.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: destination });
    assert.equal(inner.connection.destroyed, true);
    assert.equal(inner.timers.size, 0);
    assert.equal(inner.patches.at(-1).code, destination ? 'botMovedToChannel' : 'botKickedFromChannel');
    const count = inner.patches.length;
    inner.change('connecting');
    inner.client.emit('error', new Error('late voice error'));
    inner.client.emit('shardDisconnect');
    assert.equal(inner.patches.length, count, 'a terminated session stays silent');
  }
});

test('session disposal always resets the disconnecting flag after a synchronous failure', async () => {
  const context = vm.createContext({
    setTimeout, clearTimeout,
    disposeOpusPipeline() {},
    getDiscordClient: () => ({ destroy() { throw new Error('destroy failed'); } }),
    setDiscordClient() {}
  });
  vm.runInContext(`
    let discordDisconnecting = false;
    let opusPipelineRecoveryAttempts = 2;
    let audioPlayer = null;
    let voiceConnection = null;
    ${block('async function disposeDiscordSession()', '// Создание плеера и голосового соединения')}
  `, context);
  await vm.runInContext('disposeDiscordSession()', context);
  assert.equal(vm.runInContext('discordDisconnecting', context), false);
});

test('a destroyed connection reports failure without scheduled retries', () => {
  const h = harness();
  h.change('ready');
  h.change('signalling');
  h.change('destroyed');
  assert.equal(h.patches.at(-1).code, 'voiceConnectionClosed');
  assert.equal(h.timers.size, 0);

  const beforeKick = h.patches.length;
  h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: null });
  assert.equal(h.patches.length, beforeKick + 1, 'the kick is reported exactly once');
  assert.equal(h.patches.at(-1).code, 'botKickedFromChannel');
  h.client.emit('voiceStateUpdate', { channelId: 'channel' }, { id: 'bot', channelId: null });
  assert.equal(h.patches.length, beforeKick + 1, 'a terminated session stays silent');
  assert.equal(h.timers.size, 0);
});
