// Regression test for the saved Discord token after the app rename.
// safeStorage keeps its key in "Local State" inside the Electron userData folder,
// so a renamed app starts with a new key and cannot decrypt tokens saved by the
// previous build. These checks run the real functions from src/main.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const root = path.resolve(__dirname, '..', '..');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-token-'));
const appDataPath = path.join(tempRoot, 'appData');
const userDataPath = path.join(appDataPath, 'hdab');
fs.mkdirSync(appDataPath, { recursive: true });

const noop = () => {};
const chain = new Proxy(function () { return chain; }, {
  get: (t, k) => {
    if (k === 'then' || k === 'catch' || k === 'finally') return undefined;
    if (k === Symbol.toPrimitive || k === Symbol.iterator) return undefined;
    return chain;
  },
  apply: () => chain,
  construct: () => chain
});
const never = new Promise(() => {});
const appStub = {
  getPath: name => {
    if (name === 'userData') return userDataPath;
    if (name === 'appData') return appDataPath;
    return tempRoot;
  },
  requestSingleInstanceLock: () => true,
  get whenReady() { return () => never; },
  on: () => appStub,
  once: () => appStub,
  commandLine: { appendSwitch: noop },
  disableHardwareAcceleration: noop
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return new Proxy({ app: appStub }, {
      get: (t, k) => (k === 'app' ? appStub : chain)
    });
  }
  return origLoad.apply(this, arguments);
};

// Дomain безопасного хранилища переехал в src/domains/settings.js.
const I = require(path.join(root, 'src', 'domains', 'settings.js'));

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
}

const userLocalState = path.join(userDataPath, 'Local State');
const legacyDir = path.join(appDataPath, 'soundbridge-mvp');
const legacyLocalState = path.join(legacyDir, 'Local State');

// 1. No legacy profile: nothing is created and the answer is false.
check('no previous profile leaves userData untouched', I.adoptLegacySafeStorageKey() === false && !fs.existsSync(userLocalState));

// 2. The previous build's key file is copied into the new profile folder.
fs.mkdirSync(legacyDir, { recursive: true });
fs.writeFileSync(legacyLocalState, '{"os_crypt":{"encrypted_key":"old-key"}}');
check('previous key is adopted', I.adoptLegacySafeStorageKey() === true);
check(
  'adopted key is byte-identical',
  fs.readFileSync(userLocalState, 'utf8') === fs.readFileSync(legacyLocalState, 'utf8')
);

// 3. An existing key is never overwritten.
fs.writeFileSync(userLocalState, '{"os_crypt":{"encrypted_key":"current-key"}}');
check('existing key is kept', I.adoptLegacySafeStorageKey() === false);
check('existing key content preserved', fs.readFileSync(userLocalState, 'utf8').includes('current-key'));

// 4. Decrypt failures produce an instruction, not a raw ciphertext dump.
const decryptFailure = I.describeTokenReadFailure(
  'Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.',
  'Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.'
);
check('decrypt failure asks for the token again', /Вставь токен бота заново/.test(decryptFailure), decryptFailure.slice(0, 60));
check('decrypt failure hides the raw OpenSSL text', !/safeStorage\.decryptStringAsync/.test(decryptFailure));

const otherFailure = I.describeTokenReadFailure('Windows не вернула расшифрованный токен.', 'Резервная SQLite-база не прошла проверку целостности.');
check('other failures keep both reasons', /Основная запись/.test(otherFailure) && /резервная копия/i.test(otherFailure), otherFailure.slice(0, 60));

fs.rmSync(tempRoot, { recursive: true, force: true });

for (const result of results) {
  console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.detail ? ` (${result.detail})` : ''}`);
}
const failures = results.filter(result => !result.ok);
if (failures.length) {
  console.error(`${failures.length} of ${results.length} checks failed`);
  process.exit(1);
}
console.log(`${results.length} checks passed`);
