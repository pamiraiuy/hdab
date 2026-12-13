// Ported from Kenku FM (src/preload/managers/PCMStream.worklet.js).
//
// 16-bit PCM ring buffer: each full cycle posts a frame if the bounded
// MessagePort queue has capacity; otherwise that frame is dropped. There is
// no resampling, and congestion does not stop the AudioContext clock.
//
// `bufferSize` is measured in Int16 values (samples across both channels).
class PcmStreamProcessor extends AudioWorkletProcessor {
  constructor(config) {
    super(config);
    const requested = config?.parameterData?.bufferSize
      || config?.processorOptions?.bufferSize
      || 960;
    const size = Math.max(2, Math.floor(Number(requested)) || 960);
    this.buffer = new Int16Array(size % 2 === 0 ? size : size + 1);
    this.pointer = 0;
    this.pendingFrames = 0;
    this.port.onmessage = event => {
      if (event.data === 'frame-consumed') this.pendingFrames = Math.max(0, this.pendingFrames - 1);
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input.length >= 2) {
      this.bufferPCM(this.floatTo16BitPCM(input[0], input[1]));
    }
    return true;
  }

  bufferPCM(pcm) {
    for (let i = 0; i < pcm.length; i++) {
      this.buffer[this.pointer] = pcm[i];
      this.pointer = (this.pointer + 1) % this.buffer.length;
      if (this.pointer === 0 && this.pendingFrames < 16) {
        // Bound MessagePort backlog when the capture renderer is busy
        // (16 frames = 320 ms of headroom against renderer jank).
        this.pendingFrames++;
        this.port.postMessage(this.buffer);
      }
    }
  }

  floatTo16BitPCM(left, right) {
    const needed = left.length * 2;
    // Буфер переиспользуется между квантами: на 48 кГц аллокация на каждый
    // квант давала ~375 массивов в секунду.
    if (!this.scratch || this.scratch.length !== needed) this.scratch = new Int16Array(needed);
    const pcm = this.scratch;
    for (let i = 0; i < left.length; i++) {
      pcm[i * 2] = this.toInt16(left[i]);
      pcm[i * 2 + 1] = this.toInt16(right[i]);
    }
    return pcm;
  }

  toInt16(sample) {
    const clamped = Math.max(-1, Math.min(1, sample || 0));
    return clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
}

registerProcessor('pcm-stream', PcmStreamProcessor);
