'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const directory = path.join(__dirname, 'tests');
// Инвентарь наборов: пропавший, переименованный или неописанный набор роняет
// прогон сразу. Документация отставала молча — scripts/tests/README.md обещал
// 16 наборов при 21 — поэтому инвентарь заставляет обновлять и описание тоже.
const EXPECTED_SUITES = [
  'test-app-dialog.cjs',
  'test-app-wiring.cjs',
  'test-browser-tabs.cjs',
  'test-capture-backpressure.cjs',
  'test-capture-idle.cjs',
  'test-capture-manager.cjs',
  'test-capture-silence.cjs',
  'test-component-storage.cjs',
  'test-component-updates.cjs',
  'test-contracts.cjs',
  'test-discord-discovery.cjs',
  'test-discord-lifecycle.cjs',
  'test-gateway-recovery.cjs',
  'test-discord-picker.cjs',
  'test-discord-rest-retries.cjs',
  'test-domain-imports.cjs',
  'test-ffmpeg-lifecycle.cjs',
  'test-i18n-rules.cjs',
  'test-idle-activity.cjs',
  'test-ipc-events.cjs',
  'test-library-drag.cjs',
  'test-main-lifecycle.cjs',
  'test-opus-encoder-config.cjs',
  'test-opus-prebuild.cjs',
  'test-opus-recovery.cjs',
  'test-pcm-backpressure.cjs',
  'test-play-race.cjs',
  'test-player-modes.cjs',
  'test-player-shortcuts.cjs',
  'test-playlists.cjs',
  'test-playlists-ui.cjs',
  'test-preload-subscriptions.cjs',
  'test-pcm-worklet.cjs',
  'test-renderer-core.cjs',
  'test-perf-reads.cjs',
  'test-settings-schema.cjs',
  'test-token-storage.cjs',
  'test-track-drag.cjs',
  'test-track-reorder.cjs',
  'test-update-network.cjs',
  'test-updates-ui.cjs',
  'test-voice-monitoring.cjs',
  'test-ytdlp.cjs'
];
const tests = fs.readdirSync(directory).filter(name => /^test-.*\.cjs$/.test(name)).sort();
assert.deepEqual(
  tests,
  [...EXPECTED_SUITES].sort(),
  'Discovered suites differ from EXPECTED_SUITES. Add the new suite to the inventory and to scripts/tests/README.md, or restore a deleted one.'
);
let failed = 0;
for (const name of tests) {
  console.log(`\n${name}`);
  const result = spawnSync(process.execPath, [path.join(directory, name)], {
    cwd: root,
    stdio: 'inherit',
    timeout: 30_000,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      HDAB_DISABLE_COMPONENT_UPDATES: '1'
    })
  });
  if (result.error) console.error(result.error.message);
  if (result.error || result.status !== 0) failed++;
}
console.log(`\n${tests.length - failed}/${tests.length} test suites passed.`);
process.exitCode = failed ? 1 : 0;
