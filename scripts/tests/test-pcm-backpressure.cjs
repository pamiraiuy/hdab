'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

// Сток PCM в кодер Discord живёт в domains/discord-voice.js.
const source = fs.readFileSync(path.join(__dirname, '../../src/domains/discord-voice.js'), 'utf8');
const match = source.match(/^function onPcmFrame\(frame\) \{[\s\S]*?^\}/m);
assert.ok(match, 'onPcmFrame must exist');
const sandbox = {
  Buffer, CHANNELS: 2, PCM_FRAME_BYTES: 3840, opusEncoder: null, blockedPcmEncoder: null,
  idleAudioState: { suspended: false }, firstPcmFrameLogged: false,
  console: { info() {}, warn() {} }
};
// onPcmFrame читает состояние простоя через инъекцию аудио-домена, поэтому
// контекст должен предоставить хук заглушкой.
sandbox.getIdleState = () => ({ suspended: false });
vm.runInNewContext(`${match[0]}\nthis.acceptFrame = onPcmFrame;`, sandbox);
function encoder(accept) {
  const stream = new EventEmitter();
  stream.frames = [];
  stream.write = frame => { stream.frames.push(frame); return accept; };
  return stream;
}
const first = encoder(false);
sandbox.opusEncoder = first;
const frame = Buffer.alloc(3840, 1);
sandbox.acceptFrame(frame);
for (let i = 0; i < 1000; i++) sandbox.acceptFrame(Buffer.alloc(3840, 2));
assert.deepEqual(first.frames, [frame], 'write=false accepts its frame once and drops later frames');
assert.equal(first.listenerCount('drain'), 1, 'congestion must not accumulate drain listeners');
first.emit('drain');
const current = Buffer.alloc(3840, 3);
sandbox.acceptFrame(current);
assert.deepEqual(first.frames, [frame, current], 'drain resumes with current audio, without replaying dropped frames');

const replacement = encoder(false);
sandbox.opusEncoder = replacement;
sandbox.acceptFrame(current);
assert.deepEqual(replacement.frames, [current], 'replacement encoder must not inherit old congestion');
first.emit('drain');
sandbox.acceptFrame(frame);
assert.deepEqual(replacement.frames, [current], 'stale drain must not unblock congested replacement');
replacement.emit('drain');
sandbox.acceptFrame(frame);
assert.deepEqual(replacement.frames, [current, frame], 'replacement resumes on its own drain');

// Протокол «один кадр 20 мс на сообщение»: составной кадр отклоняется целиком.
sandbox.acceptFrame(Buffer.alloc(7680, 9));
sandbox.acceptFrame(Buffer.alloc(0));
sandbox.acceptFrame('not a buffer');
assert.deepEqual(replacement.frames, [current, frame], 'frames that are not exactly one PCM frame are dropped whole');
console.log('PCM backpressure test passed: bounded writes, drain, replacement, stale drain, strict frame size.');
