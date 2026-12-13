'use strict';

// Contract test for the PCM worklet ported from Kenku FM:
//  - one message per full ring cycle (960 * 2 Int16 values = 20 ms @ 48 kHz stereo)
//  - samples are passed through unchanged: no resampling, no overlap, no gap
//  - the frame cadence is exactly 50 Hz
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const workletPath = path.resolve(
  process.argv[2] || path.join(process.cwd(), 'src', 'audio', 'pcm-stream.worklet.js')
);
const source = fs.readFileSync(workletPath, 'utf8');
const FRAME_VALUES = 960 * 2;

let Processor;
class MockAudioWorkletProcessor {
  constructor() {
    this.port = {
      messages: [],
      postMessage(data) {
        // AudioWorklet postMessage structured-clones: copy like the browser does.
        this.messages.push(Int16Array.from(data));
      }
    };
  }
}
const sandbox = {
  AudioWorkletProcessor: MockAudioWorkletProcessor,
  registerProcessor(name, ctor) {
    if (name !== 'pcm-stream') throw new Error(`Unexpected processor name: ${name}`);
    Processor = ctor;
  },
  Float32Array,
  Int16Array,
  Math,
  Number
};
vm.runInNewContext(source, sandbox, { filename: workletPath });
if (!Processor) throw new Error('Processor was not registered.');

const toInt16 = value => {
  const clamped = Math.max(-1, Math.min(1, value));
  return Math.trunc(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
};

const BLOCK = 128;
const node = new Processor({ processorOptions: { bufferSize: FRAME_VALUES } });
if (node.buffer.length !== FRAME_VALUES) {
  throw new Error(`Ring must hold one 20 ms frame, got ${node.buffer.length}.`);
}

const left = [];
const right = [];
const BLOCKS = 1875; // 5 s of audio
for (let block = 0; block < BLOCKS; block++) {
  const l = new Float32Array(BLOCK);
  const r = new Float32Array(BLOCK);
  for (let i = 0; i < BLOCK; i++) {
    const n = block * BLOCK + i;
    l[i] = ((n % 1000) / 1000) * 2 - 1;
    r[i] = -l[i] / 2;
  }
  left.push(...l);
  right.push(...r);
  node.process([[l, r]]);
  while (node.pendingFrames > 0) node.port.onmessage({ data: 'frame-consumed' });
}

const messages = node.port.messages;
if (messages.length !== 250) {
  throw new Error(`5 s of input must produce 250 frames, got ${messages.length}.`);
}

const flat = new Int16Array(messages.length * FRAME_VALUES);
messages.forEach((frame, index) => {
  if (frame.length !== FRAME_VALUES) {
    throw new Error(`Unexpected frame shape: ${frame.length} values.`);
  }
  flat.set(frame, index * FRAME_VALUES);
});

for (let n = 0; n < flat.length / 2; n++) {
  if (flat[n * 2] !== toInt16(left[n]) || flat[n * 2 + 1] !== toInt16(right[n])) {
    throw new Error(`PCM sample ${n} was altered by the worklet.`);
  }
}

const stalled = new Processor({ processorOptions: { bufferSize: FRAME_VALUES } });
for (let i = 0; i < 100; i++) stalled.bufferPCM(new Int16Array(FRAME_VALUES).fill(i));
if (stalled.port.messages.length !== 16) throw new Error('Worklet backlog is not bounded.');
stalled.port.onmessage({ data: 'frame-consumed' });
stalled.bufferPCM(new Int16Array(FRAME_VALUES).fill(100));
if (stalled.port.messages.length !== 17 || stalled.port.messages[16][0] !== 100) {
  throw new Error('Worklet did not resume with current audio after congestion.');
}
console.log('PCM worklet test passed: cadence, samples, bounded backlog and recovery.');
