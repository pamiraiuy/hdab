// Конфигурация Opus-энкодера: битрейт, FEC и ожидаемая потеря пакетов
// выставляются явно, а не дефолтами libopus; сбой настройки не роняет
// создание кодека (горячий путь connect должен выжить любой ценой).
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const voiceSource = fs.readFileSync(path.join(root, 'src', 'domains', 'discord-voice.js'), 'utf8');

const configureMatch = voiceSource.match(/^function configureOpusEncoder\([\s\S]*?^\}/m);
assert.ok(configureMatch, 'configureOpusEncoder not found in discord-voice.js');
const configureSource = configureMatch[0];

function runConfigure(encoder) {
  const warnings = [];
  const sandbox = {
    console: { warn(...args) { warnings.push(args.join(' ')); } },
    encoder
  };
  vm.createContext(sandbox);
  vm.runInContext(`${configureSource}\nconfigureOpusEncoder(encoder);`, sandbox);
  return warnings;
}

function recordingEncoder(overrides = {}) {
  const calls = [];
  return {
    calls,
    encoder: {
      setBitrate(value) { calls.push(['bitrate', value]); if (overrides.bitrateThrows) throw new Error('ctl failed'); },
      setFEC(value) { calls.push(['fec', value]); if (overrides.fecThrows) throw new Error('ctl failed'); },
      setPLP(value) { calls.push(['plp', value]); if (overrides.plpThrows) throw new Error('ctl failed'); }
    }
  };
}

test('encoder is configured for music: 128 kbps, in-band FEC, 10% expected loss', () => {
  const { calls, encoder } = recordingEncoder();
  const warnings = runConfigure(encoder);
  assert.deepEqual(calls, [
    ['bitrate', 128_000],
    ['fec', true],
    ['plp', 0.1]
  ]);
  assert.deepEqual(warnings, []);
});

test('an encoder without the prism helpers keeps its library defaults', () => {
  // Заглушки без setBitrate/setFEC/setPLP (например, другой бэкенд) не падают.
  const warnings = runConfigure({});
  assert.deepEqual(warnings, []);
});

test('a failing CTL never escapes configureOpusEncoder', () => {
  for (const overrides of [{ bitrateThrows: true }, { fecThrows: true }, { plpThrows: true }]) {
    const { encoder } = recordingEncoder(overrides);
    assert.doesNotThrow(() => runConfigure(encoder));
  }
});

test('a failing CTL aborts the remaining settings but is logged', () => {
  const { calls, encoder } = recordingEncoder({ bitrateThrows: true });
  const warnings = runConfigure(encoder);
  assert.deepEqual(calls, [['bitrate', 128_000]], 'a throwing setter stops the sequence');
  assert.equal(warnings.length, 1, 'the failure is logged for diagnostics');
});

test('both encoder construction sites go through configureOpusEncoder', () => {
  const pipeline = voiceSource.slice(
    voiceSource.indexOf('function createOpusPipeline('),
    voiceSource.indexOf('function disconnectDiscord(')
  );
  assert.ok(pipeline.includes('configureOpusEncoder(encoder)'),
    'createOpusPipeline must configure the live encoder');
  const warmUp = voiceSource.match(/function warmUpOpusEncoder\(\) \{[\s\S]*?\n\}/)[0];
  assert.ok(warmUp.includes('configureOpusEncoder(warm)'),
    'warm-up must pay the same configuration cost as the live path');
});
