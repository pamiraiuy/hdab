// Хранилище компонентов в профиле: приложение должно выбирать только
// %APPDATA%/hdab/components и не падать на повреждённом current.json.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-components-'));
const originalLoad = Module._load;

Module._load = function (request, ...rest) {
  if (request === 'electron') {
    return {
      app: {
        getVersion: () => '1.0.0',
        isPackaged: false,
        getAppPath: () => root,
        getPath: name => (name === 'userData' ? userData : '')
      }
    };
  }
  return originalLoad.call(this, request, ...rest);
};

const domain = require(path.join(root, 'src', 'domains', 'component-updates.js'));
Module._load = originalLoad;

const componentDirectory = name => path.join(userData, 'components', name);

function installComponent(name, entry, executableRelative) {
  const directory = path.join(componentDirectory(name), path.dirname(executableRelative));
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(componentDirectory(name), executableRelative), 'binary');
  fs.writeFileSync(path.join(componentDirectory(name), 'current.json'), JSON.stringify(entry));
}

test('profile component is preferred for yt-dlp and FFmpeg', () => {
  installComponent('yt-dlp', {
    version: '2026.11.23',
    executable: '2026.11.23@aaa/yt-dlp.exe',
    checksum: 'a'.repeat(128),
    algorithm: 'sha512',
    checksumKind: 'executable',
    activatedAt: '2026-12-03T00:00:00.000Z'
  }, '2026.11.23@aaa/yt-dlp.exe');

  installComponent('ffmpeg', {
    version: '9.1',
    executable: '9.1@bbb/ffmpeg.exe',
    checksum: 'b'.repeat(64),
    algorithm: 'sha256',
    checksumKind: 'archive',
    activatedAt: '2026-12-03T00:00:00.000Z'
  }, '9.1@bbb/ffmpeg.exe');

  const ytDlp = domain.resolveActiveComponentSync('ytDlp');
  assert.equal(ytDlp.source, 'updated');
  assert.equal(ytDlp.version, '2026.11.23');
  assert.equal(
    domain.getComponentExecutable('ytDlp'),
    path.join(componentDirectory('yt-dlp'), '2026.11.23@aaa', 'yt-dlp.exe')
  );

  assert.equal(domain.getComponentExecutable('ffmpeg', { optional: true }), path.join(componentDirectory('ffmpeg'), '9.1@bbb', 'ffmpeg.exe'));
});

test('missing component reports the profile path, not a bundled copy', () => {
  fs.rmSync(path.join(componentDirectory('yt-dlp'), 'current.json'), { force: true });
  assert.equal(domain.resolveActiveComponentSync('ytDlp').source, 'missing');
  assert.equal(domain.getComponentExecutable('ytDlp', { optional: true }), null);
  assert.throws(
    () => domain.getComponentExecutable('ytDlp'),
    /Не найден yt-dlp\. Проверьте %APPDATA%\/hdab\/components\/yt-dlp/
  );
});

test('a current.json path traversal is ignored', () => {
  fs.writeFileSync(
    path.join(componentDirectory('ffmpeg'), 'current.json'),
    JSON.stringify({ version: '9.1', executable: '../evil.exe' })
  );
  assert.equal(domain.resolveActiveComponentSync('ffmpeg').source, 'missing');
});