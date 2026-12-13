// Чистые помощники renderer: форматирование, экранирование, file URL,
// громкость и палитра. Модуль не трогает DOM, поэтому проверяется напрямую.
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const core = require(path.join(root, 'src/renderer-core.js'));

test('fmt formats whole seconds and rejects non-finite values', () => {
  assert.equal(core.fmt(0), '0:00');
  assert.equal(core.fmt(59.9), '0:59');
  assert.equal(core.fmt(60), '1:00');
  assert.equal(core.fmt(125), '2:05');
  assert.equal(core.fmt(NaN), '0:00');
  assert.equal(core.fmt(Infinity), '0:00');
});

test('escapeHtml escapes every character that can break markup', () => {
  assert.equal(core.escapeHtml('<a href="x">&\'</a>'),
    '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(core.escapeHtml(null), '');
  assert.equal(core.escapeHtml(42), '42');
});

test('toFileUrl keeps drive letters and encodes path segments', () => {
  assert.equal(core.toFileUrl('C:\\Music\\My Song.mp3'), 'file:///C:/Music/My%20Song.mp3');
  assert.equal(core.toFileUrl('/home/me/a b.mp3'), 'file:///home/me/a%20b.mp3');
  assert.equal(core.toFileUrl('relative/a.mp3'), 'file:///relative/a.mp3');
});

test('clampVolume keeps values inside 0..100% and applies the fallback', () => {
  assert.equal(core.clampVolume('0.42', NaN), 0.42);
  assert.equal(core.clampVolume(-1, NaN), 0);
  assert.equal(core.clampVolume(2, NaN), 1);
  assert.ok(Number.isNaN(core.clampVolume('nope', NaN)));
  assert.equal(core.clampVolume('nope', 0.5), 0.5);
});

test('volumeAfterWheel moves by exactly one percent and rounds', () => {
  assert.equal(core.volumeAfterWheel(0.5, -1), 0.51);
  assert.equal(core.volumeAfterWheel(0.5, 1), 0.49);
  assert.equal(core.volumeAfterWheel(0.07, -1), 0.08, 'floating point must not leak into the label');
  assert.equal(core.volumeAfterWheel(1, -1), 1);
  assert.equal(core.volumeAfterWheel(0, 1), 0);
  assert.equal(core.volumeAfterWheel(0.5, 0), null);
  assert.equal(core.volumeAfterWheel('nope', -1), null);
  assert.equal(core.volumeAfterWheel(0.5, 'nope'), null);
});

test('createVolumeSaver writes only the newest value after the delay', async () => {
  const saved = [];
  const saver = core.createVolumeSaver(value => { saved.push(value); }, { delay: 1 });
  saver.schedule(0.2);
  saver.schedule(0.4);
  assert.deepEqual(saved, [], 'nothing is written before the debounce elapses');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(saved, [0.4]);
});

test('flush writes the pending value immediately and cancels the timer', async () => {
  const saved = [];
  const saver = core.createVolumeSaver(value => { saved.push(value); }, { delay: 20 });
  saver.schedule(0.25);
  await saver.flush();
  assert.deepEqual(saved, [0.25]);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(saved, [0.25], 'the cleared timer must not write a second time');
  await saver.flush();
  assert.deepEqual(saved, [0.25], 'flush without a pending value is a no-op');
});

test('a failed save goes to onError and does not reject flush', async () => {
  const errors = [];
  const saver = core.createVolumeSaver(
    () => Promise.reject(new Error('disk full')),
    { delay: 1, onError: error => errors.push(error.message) }
  );
  saver.schedule(0.5);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(errors, ['disk full']);
});

test('theme helpers validate colours and clamp brightness', () => {
  assert.equal(core.themeColor(' #AaBbCc ', '#000000'), '#AaBbCc');
  assert.equal(core.themeColor('red', '#123456'), '#123456');
  assert.equal(core.themeMix('#fff', 50, '#000'), 'color-mix(in srgb, #fff 50%, #000)');
  assert.equal(core.themeAlpha('#fff', 25), 'color-mix(in srgb, #fff 25%, transparent)');
  assert.equal(core.themeStrength(undefined), core.THEME_DEFAULT_HIGHLIGHT_STRENGTH);
  assert.equal(core.themeStrength(-10), 0);
  assert.equal(core.themeStrength(150), 100);
  assert.equal(core.themeStrength('42.4'), 42);
});

test('themeColorScheme follows the YIQ brightness threshold', () => {
  assert.equal(core.themeColorScheme('#ffffff'), 'light');
  assert.equal(core.themeColorScheme('#000000'), 'dark');
  assert.equal(core.themeColorScheme('#777777'), 'dark');
  assert.equal(core.themeColorScheme('not-a-colour'), null);
});

test('formatAppVersion joins the version and the readable platform', () => {
  assert.equal(core.formatAppVersion({ version: '1.2.3', platform: 'win32' }), '1.2.3 · Windows');
  assert.equal(core.formatAppVersion({ version: '1.2.3', platform: 'darwin' }), '1.2.3 · macOS');
  assert.equal(core.formatAppVersion({ version: '1.2.3' }), '1.2.3');
  assert.equal(core.formatAppVersion({ platform: 'linux' }), 'Linux');
  assert.equal(core.formatAppVersion(null), '');
});
