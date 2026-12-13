// Скрипт поставки нативного Opus: единственная защита цепочки — проверка
// SHA-256 иммутабельного ассета GitHub и отказ не-HTTPS редиректов. Функции
// нарезаются из scripts/prepare-opus-electron.js; main() прогоняется насквозь
// с фейковым https и tar, без сети.
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const scriptSource = fs.readFileSync(path.join(root, 'scripts', 'prepare-opus-electron.js'), 'utf8');

function block(start, end) {
  const from = scriptSource.indexOf(start);
  const to = scriptSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in prepare-opus-electron: ${start}`);
  return scriptSource.slice(from, to);
}

// Значения читаем из исходника: иначе тест слепнет к их изменению.
const constantOf = name => {
  const match = scriptSource.match(new RegExp(`const ${name} = (.*);`));
  assert.ok(match, `constant ${name} not found`);
  return match[1];
};
const ASSET_SHA256 = constantOf('ASSET_SHA256').replace(/^'|'$/g, '');
const ASSET_FILE = constantOf('ASSET_FILE').replace(/^'|'$/g, '');
const MIN_BINARY_SIZE = Number(constantOf('MIN_BINARY_SIZE').replace(/_/g, ''));
const NAPI_VERSION = Number(constantOf('NAPI_VERSION'));

// Сетевой слой глав(): отдаём управляемый ответ, настоящий https не зовём.
function fakeHttps(get) {
  return {
    get(url, options, onResponse) {
      const request = new (require('node:events').EventEmitter)();
      request.setTimeout = () => {};
      request.destroy = error => request.emit('error', error);
      queueMicrotask(() => onResponse(get(url, options, request)));
      return request;
    }
  };
}

function httpResponse(status, { headers = {}, payload = null } = {}) {
  if (payload !== null) {
    // Настоящий поток: resume/pause управляет потоком потоком в pipeline,
    // переопределять их нельзя — иначе трубопровод встаёт.
    const readable = Readable.from([payload]);
    readable.statusCode = status;
    readable.headers = headers;
    return readable;
  }
  const response = new (require('node:events').EventEmitter)();
  response.statusCode = status;
  response.headers = headers;
  response.resume = () => {};
  return response;
}

function freshProject() {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-project-'));
  const opusDirectory = path.join(project, 'node_modules', '@discordjs', 'opus');
  fs.mkdirSync(opusDirectory, { recursive: true });
  fs.writeFileSync(path.join(opusDirectory, 'package.json'), JSON.stringify({
    version: '0.11.0',
    binary: { napi_versions: [3] }
  }));
  const electronDirectory = path.join(project, 'node_modules', 'electron');
  fs.mkdirSync(electronDirectory, { recursive: true });
  fs.writeFileSync(path.join(electronDirectory, 'package.json'), JSON.stringify({ version: '45.5.0' }));
  return { project, opusDirectory, electronDirectory };
}

function prebuildDirectory(project) {
  return path.join(project, 'node_modules', '@discordjs', 'opus', 'prebuild', `electron-v45.5-napi-v${NAPI_VERSION}-win32-x64-unknown-unknown`);
}

// Загрузка песочницы: настоящие fs/path/os, фейковый https, нарезанный код.
// expectedSha подменяет константу ассета на хеш тестовой нагрузки — сам
// иммутабельный хеш в тесте не подделывается, проверяется механизм.
function loadScript({ https, process: platformProcess, expectedSha = null, project, tarExtract = async () => {} }) {
  const logs = [];
  const fakeRequire = Object.assign(id => {
    if (id === 'node:fs') return fs;
    if (id === 'node:path') return path;
    return { x: tarExtract };
  }, { resolve: () => '/fake/node-pre-gyp' });
  const context = vm.createContext({
    console: { info: message => logs.push(['info', message]), error: message => logs.push(['error', message]), warn: message => logs.push(['warn', message]), log: () => {} },
    https,
    crypto, fs, path, os, Transform, pipeline, URL, Readable, Buffer, Promise, Error,
    process: platformProcess || process,
    __dirname: path.join(project, 'scripts'),
    require: fakeRequire
  });

  const constants = `
    const OPUS_VERSION = ${constantOf('OPUS_VERSION')};
    const NAPI_VERSION = ${constantOf('NAPI_VERSION')};
    const SOURCE_NODE_ABI = ${constantOf('SOURCE_NODE_ABI')};
    const ASSET_FILE = ${constantOf('ASSET_FILE')};
    const ASSET_URL = ${constantOf('ASSET_URL')};
    const ASSET_SHA256 = ${expectedSha ? `'${expectedSha}'` : constantOf('ASSET_SHA256')};
    const MIN_BINARY_SIZE = ${constantOf('MIN_BINARY_SIZE')};
    const projectRoot = path.resolve(__dirname, '..');
    const opusRoot = path.join(projectRoot, 'node_modules', '@discordjs', 'opus');
    const opusPackagePath = path.join(opusRoot, 'package.json');
    const electronPackagePath = path.join(projectRoot, 'node_modules', 'electron', 'package.json');
  `;

  vm.runInContext(
    constants +
    block('function readJson(', 'function downloadHttps(') +
    block('function downloadHttps(', 'function sha256File(') +
    block('function sha256File(', 'function findFileRecursive(') +
    block('function findFileRecursive(', 'function resolveElectronPrebuildPath(') +
    block('function resolveElectronPrebuildPath(', 'async function main(') +
    block('async function main(', '\nmain().catch('),
    context
  );
  vm.runInContext('globalThis.downloadHttps = downloadHttps; globalThis.findFileRecursive = findFileRecursive; globalThis.resolveElectronPrebuildPath = resolveElectronPrebuildPath; globalThis.runMain = () => main();', context);
  return { run: code => vm.runInContext(code, context), logs };
}

// --- downloadHttps ---
test('a payload with the expected hash resolves and lands on disk', async () => {
  const payload = Buffer.from('opus-prebuild-payload');
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-dl-')), ASSET_FILE);
  const h = loadScript({ https: fakeHttps(() => httpResponse(200, { payload })), expectedSha, project: freshProject().project });

  await h.run(`downloadHttps('https://example.invalid/asset.tar.gz', ${JSON.stringify(destination)})`);
  assert.equal(fs.readFileSync(destination).toString(), 'opus-prebuild-payload');
});

test('a payload with a wrong hash is rejected and deleted', async () => {
  const payload = Buffer.from('tampered-payload');
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-dl-')), ASSET_FILE);
  const h = loadScript({ https: fakeHttps(() => httpResponse(200, { payload })), expectedSha: 'f'.repeat(64), project: freshProject().project });

  await assert.rejects(
    h.run(`downloadHttps('https://example.invalid/asset.tar.gz', ${JSON.stringify(destination)})`),
    /SHA-256 mismatch/
  );
  assert.equal(fs.existsSync(destination), false, 'a rejected download leaves nothing behind');
});

test('a redirect to plain HTTP is refused', async () => {
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-dl-')), ASSET_FILE);
  const h = loadScript({
    https: fakeHttps(() => httpResponse(302, { headers: { location: 'http://mirror.example.invalid/asset.tar.gz' } })),
    project: freshProject().project
  });
  await assert.rejects(
    h.run(`downloadHttps('https://example.invalid/asset.tar.gz', ${JSON.stringify(destination)})`),
    /Refusing non-HTTPS redirect/
  );
});

test('a redirect chain longer than six is refused', async () => {
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-dl-')), ASSET_FILE);
  const h = loadScript({
    https: fakeHttps(() => httpResponse(302, { headers: { location: 'https://example.invalid/next.tar.gz' } })),
    project: freshProject().project
  });
  await assert.rejects(
    h.run(`downloadHttps('https://example.invalid/asset.tar.gz', ${JSON.stringify(destination)})`),
    /Too many redirects/
  );
});

test('a non-200 answer reports the HTTP status', async () => {
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-dl-')), ASSET_FILE);
  const h = loadScript({ https: fakeHttps(() => httpResponse(404)), project: freshProject().project });
  await assert.rejects(
    h.run(`downloadHttps('https://example.invalid/asset.tar.gz', ${JSON.stringify(destination)})`),
    /GitHub returned HTTP 404/
  );
});

test('a redirect within HTTPS is followed', async () => {
  const payload = Buffer.from('redirected-payload');
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-opus-dl-')), ASSET_FILE);
  let calls = 0;
  const h = loadScript({
    https: fakeHttps(_url => {
      calls += 1;
      return calls === 1
        ? httpResponse(301, { headers: { location: 'https://objects.example.invalid/real.tar.gz' } })
        : httpResponse(200, { payload });
    }),
    expectedSha,
    project: freshProject().project
  });
  await h.run(`downloadHttps('https://example.invalid/asset.tar.gz', ${JSON.stringify(destination)})`);
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(destination).toString(), 'redirected-payload');
});

// --- helpers ---
test('findFileRecursive locates a nested binary regardless of case', () => {
  const { project } = freshProject();
  const nested = path.join(project, 'extracted', 'package', 'bin');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'OPUS.NODE'), 'binary');
  const h = loadScript({ https: fakeHttps(() => httpResponse(200)), project });

  assert.equal(h.run('findFileRecursive(' + JSON.stringify(path.join(project, 'extracted')) + ', "opus.node")'), path.join(nested, 'OPUS.NODE'));
  assert.equal(h.run('findFileRecursive(' + JSON.stringify(project) + ', "missing.node")'), null);
});

test('resolveElectronPrebuildPath maps major.minor to the runtime directory', () => {
  const { project } = freshProject();
  const h = loadScript({ https: fakeHttps(() => httpResponse(200)), project });
  const resolved = h.run('resolveElectronPrebuildPath("45.5.0")');
  assert.equal(resolved, path.join(prebuildDirectory(project), 'opus.node'));
  assert.throws(() => h.run('resolveElectronPrebuildPath("45")'), /Unexpected Electron version/);
});

// --- main(): guards ---
test('main refuses a non-Windows host', async () => {
  const { project } = freshProject();
  const h = loadScript({
    https: fakeHttps(() => httpResponse(200)),
    process: { platform: 'linux', arch: 'x64' },
    project
  });
  await assert.rejects(h.run('runMain()'), /Windows x64/);
});

test('main refuses an unexpected opus package version', async () => {
  const { project, opusDirectory } = freshProject();
  fs.writeFileSync(path.join(opusDirectory, 'package.json'), JSON.stringify({ version: '0.10.0', binary: { napi_versions: [3] } }));
  const h = loadScript({ https: fakeHttps(() => httpResponse(200)), project });
  await assert.rejects(h.run('runMain()'), /Expected @discordjs\/opus 0\.11\.0/);
});

test('main refuses a package without the N-API declaration', async () => {
  const { project, opusDirectory } = freshProject();
  fs.writeFileSync(path.join(opusDirectory, 'package.json'), JSON.stringify({ version: '0.11.0', binary: {} }));
  const h = loadScript({ https: fakeHttps(() => httpResponse(200)), project });
  await assert.rejects(h.run('runMain()'), /does not declare N-API v3/);
});

// --- main(): staging ---
test('a valid marker short-circuits the run without any download', async () => {
  const { project } = freshProject();
  const directory = prebuildDirectory(project);
  fs.mkdirSync(directory, { recursive: true });
  const binaryPath = path.join(directory, 'opus.node');
  fs.writeFileSync(binaryPath, Buffer.alloc(MIN_BINARY_SIZE, 7));
  fs.writeFileSync(path.join(directory, '.hdab-opus-prebuild.json'), JSON.stringify({
    package: '@discordjs/opus@0.11.0',
    electronVersion: '45.5.0',
    assetSha256: ASSET_SHA256,
    binarySize: MIN_BINARY_SIZE,
    binarySha256: crypto.createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex')
  }));

  let requests = 0;
  const h = loadScript({ https: fakeHttps(() => { requests += 1; return httpResponse(200); }), project });
  await h.run('runMain()');
  assert.equal(requests, 0, 'an already staged binary is never downloaded again');
  assert.ok(h.logs.some(([, message]) => /already staged/.test(message)));
});

test('a stale marker re-downloads, verifies and stages the binary', async () => {
  const payload = Buffer.alloc(MIN_BINARY_SIZE + 1, 3);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const { project } = freshProject();
  const directory = prebuildDirectory(project);
  fs.mkdirSync(directory, { recursive: true });
  // Маркер есть, но хеш бинарника не сходится: пересборка обязана пойти по сети.
  fs.writeFileSync(path.join(directory, 'opus.node'), Buffer.alloc(MIN_BINARY_SIZE, 9));
  fs.writeFileSync(path.join(directory, '.hdab-opus-prebuild.json'), JSON.stringify({
    electronVersion: '45.5.0', assetSha256: ASSET_SHA256, binarySha256: '0'.repeat(64)
  }));

  // tar подставной: «распаковывает» архив в оговорённый каталог.
  const tarExtract = async ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'nested', 'opus.node'), payload);
  };
  const h = loadScript({ https: fakeHttps(() => httpResponse(200, { payload })), expectedSha, project, tarExtract });
  await h.run('runMain()');

  const binaryPath = path.join(directory, 'opus.node');
  assert.equal(fs.readFileSync(binaryPath).toString('hex'), payload.toString('hex'), 'the verified payload is staged');
  const marker = JSON.parse(fs.readFileSync(path.join(directory, '.hdab-opus-prebuild.json'), 'utf8'));
  assert.equal(marker.binarySha256, expectedSha);
  assert.equal(marker.binarySize, payload.length);
  assert.equal(marker.electronVersion, '45.5.0');
  // Маркер несёт хеш, которым действительно качали (в этом тесте константа
  // подменена на хеш тестовой нагрузки — боевой хеш проверяется тестом
  // «валидный маркер»).
  assert.equal(marker.assetSha256, expectedSha);
  assert.ok(h.logs.some(([, message]) => /staged verified/.test(message)));
});