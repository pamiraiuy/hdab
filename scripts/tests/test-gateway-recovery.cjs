'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../../src/main.js'), 'utf8');
const voiceSource = fs.readFileSync(path.join(__dirname, '../../src/domains/discord-voice.js'), 'utf8');

test('main and voice domains do not start automatic reconnection attempts', () => {
  assert.doesNotMatch(source, /gatewayRecovery|setGatewayRecoveryHook|restartCaptureForPlayback/);
  assert.doesNotMatch(voiceSource, /setGatewayRecoveryHook|VOICE_RECONNECT_|\.rejoin\(/);
});
