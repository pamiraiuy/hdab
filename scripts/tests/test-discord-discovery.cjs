// Exercises the real discoverDiscordGuilds function with a fake Discord client:
// voice-only filtering, Stage exclusion, permission/full reasons and cleanup.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../src/domains/discord-client.js'), 'utf8');
const errorsSource = fs.readFileSync(path.join(__dirname, '../../src/domains/errors.js'), 'utf8');
// REST-опции клиента живут в constants.js: в vm они подставляются литералом,
// чтобы срез не зависел от require('../constants.js').
const constantsSource = fs.readFileSync(path.join(__dirname, '../../src/constants.js'), 'utf8');
const restOptionsLiteral = constantsSource.match(/const DISCORD_REST_OPTIONS = (\{[^;]+\});/)[1];

function block(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries: ${start}`);
  return source.slice(from, to);
}

function blockFrom(fileSource, start, end) {
  const from = fileSource.indexOf(start);
  const to = fileSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in errors.js: ${start}`);
  return fileSource.slice(from, to);
}

function permissions(allowed) {
  return { has: flag => allowed.includes(flag) };
}

function voiceChannel(id, name, allowed, overrides = {}) {
  return {
    id,
    name,
    type: 2,
    parentId: 'category',
    parent: { name: 'Music' },
    rawPosition: 1,
    userLimit: 0,
    full: false,
    permissionsFor: () => permissions(allowed),
    ...overrides
  };
}

// Категория как в discord.js: тип GuildCategory, своя позиция в списке групп.
function category(id, name, rawPosition) {
  return {
    id,
    name,
    type: 4,
    parentId: null,
    parent: null,
    rawPosition,
    permissionsFor: () => permissions([1, 2, 4])
  };
}

function guild(id, name, channels) {
  return {
    id,
    name,
    channels: { cache: new Map(channels.map(channel => [channel.id, channel])) },
    roles: { cache: new Map([[id, { permissions: 7 }]]) },
    members: { me: { id: 'bot', _roles: [] }, fetchMe: async () => ({ id: 'bot', _roles: [] }) }
  };
}

async function main() {
  const clients = [];
  let saves = 0;
  let savedProfiles = [];
  let releaseDestroy = null;
  let deferDestroy = false;
  let activeClient = null;
  const fixtureGuilds = new Map([
    ['alpha', guild('alpha', 'Alpha', [
      voiceChannel('ok', 'General', [1, 2, 4], { rawPosition: 1 }),
      voiceChannel('no-connect', 'Quiet', [1, 4], { rawPosition: 2 }),
      voiceChannel('full', 'Full', [1, 2, 4], { full: true, userLimit: 10, rawPosition: 3 }),
      voiceChannel('full-movable', 'Movable Full', [1, 2, 4, 8], { full: true, userLimit: 10, rawPosition: 4 }),
      { id: 'stage', name: 'Stage', type: 13, parent: null, rawPosition: 2, permissionsFor: () => permissions([1, 2, 4]) },
      { id: 'text', name: 'Text', type: 0, parent: null, rawPosition: 3 }
    ])],
    ['beta', guild('beta', 'Beta', [
      voiceChannel('beta-voice', 'Lounge', [1, 2, 4])
    ])],
    // Порядок как в клиенте Discord: каналы без категории сверху, затем
    // категории по позиции, внутри категории — по позиции канала.
    ['gamma', guild('gamma', 'Gamma', [
      category('cat-a', 'Category A', 0),
      category('cat-b', 'Category B', 1),
      voiceChannel('a2', 'A2', [1, 2, 4], { parentId: 'cat-a', parent: { name: 'Category A' }, rawPosition: 5 }),
      voiceChannel('b1', 'B1', [1, 2, 4], { parentId: 'cat-b', parent: { name: 'Category B' }, rawPosition: 0 }),
      voiceChannel('top', 'Top', [1, 2, 4], { parentId: null, parent: null, rawPosition: 12 }),
      voiceChannel('a1', 'A1', [1, 2, 4], { parentId: 'cat-a', parent: { name: 'Category A' }, rawPosition: 0 })
    ])]
  ]);

  class Client {
    constructor() {
      clients.push(this);
      this.destroyed = false;
      this.user = { id: 'bot-id', tag: 'Hjvfy#1234' };
      this.guilds = {
        cache: new Map(fixtureGuilds),
        fetch: async () => new Map()
      };
    }
    async login(token) {
      this.loggedIn = true;
      this.token = token;
      if (token === 'hang') return new Promise(() => {});
    }
    async destroy() {
      if (deferDestroy) await new Promise(resolve => { releaseDestroy = resolve; });
      this.destroyed = true;
    }
  }

  const context = vm.createContext({
    AbortController,
    Promise,
    Error,
    String,
    Map,
    console,
    Client,
    GatewayIntentBits: { Guilds: 1, GuildVoiceStates: 2 },
    ChannelType: { GuildVoice: 2, GuildStageVoice: 13, GuildCategory: 4 },
    PermissionFlagsBits: { ViewChannel: 1, Connect: 2, Speak: 4, MoveMembers: 8 },
    setTimeout,
    clearTimeout,
    discordConnectError: (code, message, args = {}) => Object.assign(new Error(message), { code, args }),
    loadDiscordProfile: async () => ({
      ok: true,
      found: true,
      token: 'saved-token',
      guildId: 'alpha',
      channelId: 'ok'
    }),
    saveDiscordProfile: async payload => { saves += 1; savedProfiles.push(payload); },
    activeClient
  });

  vm.runInContext(`
    let discordClient = null;
    const discordClientTokens = new WeakMap();
    // discordGeneration, discordOperationQueue, discordConnectController и
    // discordDiscoveryController объявляются срезом detachDiscordClient..
    // waitForDiscordOperation из domains/discord-client.js.
    const DISCORD_DISCOVERY_TIMEOUT_MS = 20_000;
    const DISCORD_REST_OPTIONS = ${restOptionsLiteral};
    ${block('function rememberDiscordClientToken(', 'function detachDiscordClient(')}
    ${block('function detachDiscordClient(', 'function waitForDiscordOperation(')}
    ${block('function waitForDiscordOperation(', 'function cleanDiscordToken(')}
    ${blockFrom(errorsSource, 'function discordConnectError(', '\nmodule.exports')}
    ${block('function cleanDiscordToken(', 'function discordTokenInvalidError(')}
    ${block('const DISCORD_DISCOVERY_PASSTHROUGH_CODES = new Set([', 'function abortDiscordDiscovery(')}
    ${block('function abortDiscordDiscovery(', 'async function discoverDiscordGuilds(')}
    ${block('async function discoverDiscordGuilds(', '// --- Экспорт ---')}
  `, context);

  const discover = details => vm.runInContext('discoverDiscordGuilds', context)(details);
  const discoverChannels = details => vm.runInContext('discoverDiscordChannels', context)(details);

  // A temporary client is used when no session is active.
  const result = await discover({ token: 'fresh-token', includeChannels: true });
  assert.equal(result.ok, true);
  assert.equal(result.botTag, 'Hjvfy#1234');
  assert.equal(clients.length, 1);
  assert.equal(clients[0].destroyed, true, 'temporary discovery client must be destroyed');
  assert.equal(clients[0].loggedIn, true);
  assert.equal(saves, 1, 'a successful load persists the token');
  // Поля по отдельности: объект приходит из песочницы vm, и целочисленное
  // сравнение объектов разных realm в Node капризничает.
  assert.equal(savedProfiles[0].token, 'fresh-token');
  assert.equal(savedProfiles[0].botTag, 'Hjvfy#1234');
  assert.deepEqual(Object.keys(savedProfiles[0]).sort(), ['botTag', 'token'],
    'discovery persists only the proven token and bot tag');

  assert.deepEqual(Array.from(result.guilds, entry => entry.name), ['Alpha', 'Beta', 'Gamma']);
  const alpha = result.guilds[0];
  assert.deepEqual(Array.from(alpha.channels, channel => channel.name), ['General', 'Quiet', 'Full', 'Movable Full']);

  // Один сервер, где порядок задают категории: канал без категории стоит выше
  // любой категории, даже с большей rawPosition.
  const gamma = result.guilds.find(entry => entry.name === 'Gamma');
  assert.deepEqual(
    Array.from(gamma.channels, channel => channel.name),
    ['Top', 'A1', 'A2', 'B1'],
    'channels follow the official Discord order: uncategorized first, then categories by position'
  );

  const [general, quiet, full] = alpha.channels;
  assert.equal(general.available, true);
  assert.equal(general.unavailableReasons.length, 0);
  assert.equal(general.parentName, 'Music');

  assert.equal(quiet.available, false);
  assert.deepEqual(Array.from(quiet.unavailableReasons), ['noConnect']);

  assert.equal(full.available, false);
  assert.deepEqual(Array.from(full.unavailableReasons), ['full']);

  // Discord пускает в заполненный канал того, у кого есть право перемещения
  // участников: такой канал доступен боту.
  const fullMovable = alpha.channels.find(channel => channel.id === 'full-movable');
  assert.equal(fullMovable.available, true);
  assert.equal(fullMovable.unavailableReasons.length, 0);
  assert.equal(fullMovable.full, true);

  // An existing session is reused and never destroyed by discovery.
  const existing = new Client();
  existing.token = 'saved-token';
  context.activeClient = existing;
  vm.runInContext('discordClient = activeClient; rememberDiscordClientToken(activeClient, "saved-token");', context);
  const reused = await discover({});
  assert.equal(reused.ok, true);
  assert.equal(clients.length, 2, 'no second client for an active session');
  assert.equal(existing.destroyed, false);
  assert.equal(saves, 2, 'reusing the session persists the token too');
  assert.ok(savedProfiles.every(profile => profile.guildId === undefined && profile.channelId === undefined),
    'discovery must never persist server or channel ids');

  const different = await discover({ token: 'other-token' });
  assert.equal(different.ok, true);
  assert.equal(clients.length, 3, 'a different token needs its own authenticated client');
  assert.equal(clients[2].token, 'other-token');
  assert.equal(clients[2].destroyed, true);
  assert.equal(existing.destroyed, false);

  fixtureGuilds.get('alpha').channels.cache.set('unknown',
    voiceChannel('unknown', 'Unknown', [], { permissionsFor: () => null }));
  const unknown = await discover({ includeChannels: true });
  assert.equal(unknown.guilds[0].channels.find(channel => channel.id === 'unknown').available, false);

  // Cancellation during member lookup must not become a successful partial result.
  // Members/roles are read only in channel mode, so these scenarios pass
  // includeChannels: true explicitly (discovery no longer loads channels by default).
  const alphaGuild = fixtureGuilds.get('alpha');
  alphaGuild.members = { me: null, fetchMe: () => new Promise(() => {}) };
  const memberLookup = discover({ includeChannels: true }).then(() => null, error => error);
  await new Promise(resolve => setImmediate(resolve));
  vm.runInContext('abortDiscordDiscovery()', context);
  assert.equal((await memberLookup).code, 'discordDiscoveryCancelled');
  alphaGuild.members = { me: { id: 'bot', _roles: [] } };

  // discord.js includes @everyone in the member role cache even when it is undefined.
  const generalChannel = alphaGuild.channels.cache.get('ok');
  const originalPermissionsFor = generalChannel.permissionsFor;
  let permissionCalls = 0;
  generalChannel.permissionsFor = () => {
    permissionCalls++;
    assert.ok(alphaGuild.roles.cache.get('alpha')?.permissions != null);
    return permissions([1, 2, 4]);
  };
  let roleFetches = 0;
  alphaGuild.roles.cache.clear();
  alphaGuild.roles.fetch = async () => {
    roleFetches++;
    alphaGuild.roles.cache.set('alpha', { permissions: 7 });
    return alphaGuild.roles.cache;
  };
  const recovered = await discover({ includeChannels: true });
  assert.equal(roleFetches, 1);
  assert.equal(permissionCalls, 1);
  assert.equal(recovered.guilds[0].channels.find(channel => channel.id === 'ok').available, true);

  alphaGuild.roles.cache.clear();
  alphaGuild.roles.fetch = async () => { throw new Error('role lookup failed'); };
  const unavailable = await discover({ includeChannels: true });
  const unavailableChannel = unavailable.guilds[0].channels.find(channel => channel.id === 'ok');
  assert.equal(unavailableChannel.available, false);
  assert.deepEqual(Array.from(unavailableChannel.unavailableReasons), ['permissionsUnknown', 'noView', 'noConnect', 'noSpeak']);
  assert.equal(permissionCalls, 1, 'permissions must not be computed with missing roles');

  alphaGuild.roles.fetch = async () => alphaGuild.roles.cache;
  const incomplete = await discover({ includeChannels: true });
  assert.equal(incomplete.guilds[0].channels.find(channel => channel.id === 'ok').available, false);
  assert.equal(permissionCalls, 1, 'an incomplete fetch must not enable permission checks');

  alphaGuild.roles.fetch = () => new Promise(() => {});
  const roleLookup = discover({ includeChannels: true }).then(() => null, error => error);
  await new Promise(resolve => setImmediate(resolve));
  vm.runInContext('abortDiscordDiscovery()', context);
  assert.equal((await roleLookup).code, 'discordDiscoveryCancelled');
  assert.equal(permissionCalls, 1);
  alphaGuild.roles.cache.set('alpha', { permissions: 7 });
  delete alphaGuild.roles.fetch;
  generalChannel.permissionsFor = originalPermissionsFor;

  // A second discovery cancels a hung one and both temporary clients are closed.
  vm.runInContext('discordClient = null;', context);
  const hanging = discover({ token: 'hang' }).then(() => null, error => error);
  await new Promise(resolve => setImmediate(resolve));
  const replacement = await discover({ token: 'fresh-token' });
  assert.equal(replacement.ok, true);
  const cancellation = await hanging;
  assert.equal(cancellation.code, 'discordDiscoveryCancelled');
  assert.equal(clients[3].destroyed, true, 'cancelled discovery client must be destroyed');
  assert.equal(clients[4].destroyed, true, 'replacement discovery client must be destroyed');
  // Восемь успешных загрузок — восемь сохранений токена; отменённые не пишут.
  assert.equal(saves, 8);
  assert.ok(savedProfiles.every(profile => profile.guildId === undefined && profile.channelId === undefined),
    'discovery must never persist server or channel ids');

  deferDestroy = true;
  let completed = false;
  const closing = discover({ token: 'fresh-token' }).then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false, 'discovery must await asynchronous gateway destruction');
  const countBeforeReplacement = clients.length;
  const next = discover({ token: 'fresh-token' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clients.length, countBeforeReplacement, 'replacement login must wait for gateway cleanup');
  deferDestroy = false;
  releaseDestroy();
  await closing;
  await next;

  // READY создаёт в кэше заглушки гильдий без name: список серверов обязан
  // догрузить полные объекты, иначе вместо названия в нём окажется ID.
  const stubClient = new Client();
  stubClient.token = 'saved-token';
  let guildFetches = 0;
  stubClient.guilds = {
    cache: new Map([...fixtureGuilds.keys()].map(id => [id, { id }])),
    fetch: async options => {
      guildFetches += 1;
      const id = typeof options === 'string' ? options : options.guild;
      return fixtureGuilds.get(id);
    }
  };
  context.activeClient = stubClient;
  vm.runInContext('discordClient = activeClient; rememberDiscordClientToken(activeClient, "saved-token");', context);
  const hydrated = await discover({ includeChannels: false });
  assert.equal(guildFetches, 3, 'every READY stub is refreshed with the full guild');
  assert.deepEqual(
    Array.from(hydrated.guilds, entry => entry.name),
    ['Alpha', 'Beta', 'Gamma'],
    'READY stubs must not surface their ids as names'
  );

  const loaded = await discoverChannels({ guildId: 'beta' });
  assert.equal(loaded.guild.name, 'Beta', 'a single guild lookup also resolves the real name');

  // Быстрый режим: список серверов не тянет каналы, а каналы выбранного
  // сервера приходят отдельным запросом с прежней сортировкой и правами.
  const quick = await discover({ token: 'fresh-token', includeChannels: false });
  assert.equal(quick.ok, true);
  assert.deepEqual(Array.from(quick.guilds, entry => entry.name), ['Alpha', 'Beta', 'Gamma']);
  assert.ok(
    quick.guilds.every(entry => Array.isArray(entry.channels) && entry.channels.length === 0),
    'the guild list must not fetch or include channels'
  );

  const gammaOnly = await discoverChannels({ token: 'fresh-token', guildId: 'gamma' });
  assert.equal(gammaOnly.ok, true);
  assert.equal(gammaOnly.guild.id, 'gamma');
  assert.deepEqual(
    Array.from(gammaOnly.guild.channels, channel => channel.name),
    ['Top', 'A1', 'A2', 'B1'],
    'a single guild keeps the official Discord order'
  );
  await assert.rejects(
    discoverChannels({ token: 'fresh-token' }),
    /Сервер или канал не найден/,
    'channel discovery requires a guild id'
  );

  console.log('Discord discovery test passed: filters, permissions, reuse, cancellation, cleanup and lazy channels.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
