'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const handlers = new Map();
const acknowledgements = [];
let socket;
let node;
let ready;
const initialized = new Promise(resolve => { ready = resolve; });
class FakeSocket {
  static OPEN = 1;
  constructor() { socket = this; this.readyState = 1; this.bufferedAmount = 0; this.frames = []; }
  addEventListener(type, listener) { if (type === 'open') queueMicrotask(listener); }
  removeEventListener() {}
  send(frame) { this.frames.push(frame); this.bufferedAmount += frame.byteLength; }
}
class FakeContext {
  constructor() { this.audioWorklet = { addModule: async () => {} }; this.destination = {}; }
  createGain() { return { gain: {}, connect() {} }; }
  suspend() { throw new Error('Congestion must not suspend the capture clock'); }
}
const sandbox = {
  require(name) {
    assert.equal(name, 'electron');
    return { ipcRenderer: {
      on: (channel, handler) => handlers.set(channel, handler),
      send(channel) { if (channel === 'capture:ready') ready(); }
    } };
  },
  WebSocket: FakeSocket,
  AudioWorkletNode: class {
    constructor() { node = this; this.port = { postMessage: message => acknowledgements.push(message) }; }
    connect() {}
  },
  window: { AudioContext: FakeContext, location: { href: 'https://capture.local/capture.html' }, addEventListener() {} },
  URL, console,
  setInterval: () => 1,
  clearInterval: () => {}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../src/audio/capture-preload.js'), 'utf8'), sandbox);
(async () => {
  handlers.get('capture:init')({}, { port: 5000, token: 'test' });
  await initialized;
  const frame = new Int16Array(960 * 2);
  for (let i = 0; i < 1000; i++) node.port.onmessage({ data: frame });
  assert.equal(socket.frames.length, 16, 'WebSocket queue must accept exactly sixteen frames, including the boundary');
  assert.equal(socket.bufferedAmount, 16 * 3840);
  assert.equal(acknowledgements.length, 1000, 'dropped frames must still acknowledge the worklet');
  socket.bufferedAmount = 16 * 3840 - 1;
  node.port.onmessage({ data: frame });
  assert.equal(socket.frames.length, 16, 'a partial byte budget must not admit a full frame');
  socket.bufferedAmount = 15 * 3840;
  const current = new Int16Array(960 * 2).fill(123);
  node.port.onmessage({ data: current });
  assert.equal(socket.frames.length, 17);
  assert.equal(socket.frames[16], current, 'recovery sends current audio without replaying dropped frames');
  socket.readyState = 3;
  node.port.onmessage({ data: frame });
  assert.equal(socket.frames.length, 17, 'closed socket must not receive frames');
  assert.equal(acknowledgements.length, 1003);
  assert.ok(acknowledgements.every(message => message === 'frame-consumed'));
  console.log('Capture backpressure test passed: sixteen-frame bound, acknowledgements and live recovery.');
})().catch(error => { console.error(error); process.exitCode = 1; });
