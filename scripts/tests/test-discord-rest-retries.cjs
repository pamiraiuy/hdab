// Регрессия обрыва сети: REST-опции Discord-клиента обязаны держать retries > 0.
// После перезапуска роутера сокет из пула undici остаётся мёртвым, и первый
// запрос падает с read ECONNRESET. @discordjs/rest ретраит ECONNRESET/AbortError
// (и 5xx/429), но ТОЛЬКО пока retries > 0: с retries: 0 запрос отклонялся с
// первой попытки, поэтому после восстановления интернета не работали ни
// загрузка серверов, ни подключение (connect падает на guilds.fetch).
//
// 1) Поведенческий тест на настоящем @discordjs/rest: makeRequest подменён,
//    первые два вызова бросают ECONNRESET, третий возвращает 200. С опциями
//    приложения запрос завершается успехом; с retries: 0 — отклоняется с
//    первого ECONNRESET и makeRequest вызван ровно один раз.
// 2) Контракты исходников: оба new Client используют DISCORD_REST_OPTIONS,
//    в src/ не осталось retries: 0, константа экспортирована с retries >= 3.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const constants = require(path.join(root, 'src/constants.js'));
const { REST } = require(path.join(root, 'node_modules/@discordjs/rest/dist/index.js'));

function readSrc(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function collectSrcFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSrcFiles(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function econnReset() {
  return Object.assign(new Error('FAKE read ECONNRESET'), { code: 'ECONNRESET' });
}

// api указывает на закрытый порт: если makeRequest вдруг не подхватится,
// тест упадёт быстро и с другим сообщением, а не полезет в настоящую сеть.
function makeRest(makeRequest, overrides = {}) {
  const rest = new REST({
    ...constants.DISCORD_REST_OPTIONS,
    ...overrides,
    api: 'https://127.0.0.1:1',
    makeRequest,
    hashSweepInterval: 0,
    handlerSweepInterval: 0
  });
  rest.setToken('test-token');
  return rest;
}

test('with the app REST options an ECONNRESET from a stale socket is retried and the request succeeds', async () => {
  let calls = 0;
  const rest = makeRest(async () => {
    calls += 1;
    if (calls <= 2) throw econnReset();
    return new Response(JSON.stringify({ fake: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  const result = await rest.get('/gateway');
  assert.deepEqual(result, { fake: true });
  assert.equal(calls, 3, 'two ECONNRESET retries happened before the 200');
});

test('with retries: 0 the same stale-socket ECONNRESET fails immediately without any retry', async () => {
  let calls = 0;
  const rest = makeRest(async () => {
    calls += 1;
    throw econnReset();
  }, { retries: 0 });
  await assert.rejects(rest.get('/gateway'), /FAKE read ECONNRESET/);
  assert.equal(calls, 1, 'retries: 0 means no retry — this is what broke discovery/connect after a network restart');
});

test('the retry budget is retries+1 attempts, then the last error is thrown', async () => {
  let calls = 0;
  const rest = makeRest(async () => {
    calls += 1;
    throw econnReset();
  });
  await assert.rejects(rest.get('/gateway'), /FAKE read ECONNRESET/);
  assert.equal(calls, constants.DISCORD_REST_OPTIONS.retries + 1);
});

test('a 401 invalid-token response is not retried even with retries enabled', async () => {
  let calls = 0;
  const rest = makeRest(async () => {
    calls += 1;
    return new Response(JSON.stringify({ message: '401: Unauthorized', code: 0 }), {
      status: 401,
      headers: { 'content-type': 'application/json' }
    });
  });
  await assert.rejects(rest.get('/gateway'), /401|Unauthorized/);
  assert.equal(calls, 1, 'invalid token stays fail-fast');
});

test('the exported REST options keep retries > 0 and a positive timeout', () => {
  assert.equal(typeof constants.DISCORD_REST_OPTIONS, 'object');
  assert.ok(constants.DISCORD_REST_OPTIONS.retries >= 3, `retries must be >= 3, got ${constants.DISCORD_REST_OPTIONS.retries}`);
  assert.ok(Number.isFinite(constants.DISCORD_REST_OPTIONS.timeout) && constants.DISCORD_REST_OPTIONS.timeout > 0);
});

test('both Discord clients are constructed with the shared REST options and no retries: 0 remains in src', () => {
  const connectSrc = readSrc('src/domains/discord-connect.js');
  const clientSrc = readSrc('src/domains/discord-client.js');
  assert.match(connectSrc, /rest:\s*\{\s*\.\.\.DISCORD_REST_OPTIONS\s*\}/, 'connect client must use DISCORD_REST_OPTIONS');
  assert.match(clientSrc, /rest:\s*\{\s*\.\.\.DISCORD_REST_OPTIONS\s*\}/, 'discovery client must use DISCORD_REST_OPTIONS');
  assert.match(connectSrc, /DISCORD_REST_OPTIONS\s*[,}]/, 'discord-connect.js must import DISCORD_REST_OPTIONS');
  assert.match(clientSrc, /DISCORD_REST_OPTIONS/, 'discord-client.js must import DISCORD_REST_OPTIONS');
  for (const file of collectSrcFiles(path.join(root, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/retries:\s*0\s*[,}\]]/.test(text), `${path.relative(root, file)} still disables REST retries`);
  }
});
