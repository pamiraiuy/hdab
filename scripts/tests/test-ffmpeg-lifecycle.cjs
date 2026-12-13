const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

// FFmpeg-конвейер и импорт живут в domains/media-import.js.
const source = fs.readFileSync(path.join(__dirname, '../../src/domains/media-import.js'), 'utf8');
function harness() {
  const timers = new Map();
  const removed = [];
  const children = [];
  const spawns = [];
  let timerId = 0;
  const context = vm.createContext({
    path,
    process: { platform: 'win32' },
    randomBytes: () => ({ toString: () => 'test' }),
    getFfmpegExecutable: () => 'ffmpeg.exe',
    getLibraryAudioDirectory: () => 'output',
    MAX_EXTRACTED_AUDIO_BYTES: 1024,
    MAX_FFMPEG_RUNTIME_MS: 600000,
    // Guard завершения приходит инъекцией из main-процесса.
    shutdownGuard: () => false,
    fs: { promises: {
      mkdir: async () => {},
      rm: async file => { removed.push(file); },
      stat: async () => ({ isFile: () => true, size: 10 })
    } },
    setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: id => timers.delete(id),
    spawn: (executable, args) => {
      spawns.push({ executable, args });
      const child = new EventEmitter();
      child.pid = 123;
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = () => {};
      child.kill = () => false;
      child.unref = () => {};
      if (executable === 'ffmpeg.exe') children.push(child);
      else queueMicrotask(() => child.emit('close', 0));
      return child;
    }
  });
  // Границы срезов: конвейер уехал в domains/media-import.js, метки-окончания
  // выбираются по соседним объявлениям в этом файле.
  const ffmpegStart = source.indexOf('const activeFfmpegProcesses =');
  const ffmpegEnd = source.indexOf('function getFfmpegExecutable(');
  assert.ok(ffmpegStart >= 0 && ffmpegEnd > ffmpegStart, 'Missing source boundaries for ffmpeg state');
  const extractStart = source.indexOf('async function extractAudioFromVideo(');
  // Окончание среза: processMediaImportPaths идёт после
  // stopActiveFfmpegProcesses, которую срез тоже должен захватывать.
  const extractEnd = source.indexOf('async function processMediaImportPaths(');
  assert.ok(extractStart >= 0 && extractEnd > extractStart, 'Missing source boundaries for extractAudioFromVideo');
  vm.runInContext(
    source.slice(ffmpegStart, ffmpegEnd) +
    source.slice(extractStart, extractEnd) +
    '\nglobalThis.api = { extractAudioFromVideo, stopActiveFfmpegProcesses, activeFfmpegProcesses };',
    context
  );
  return { ...context.api, children, removed, spawns, async flush() {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  }, async fire(delay) {
    for (const [id, timer] of [...timers]) {
      if (timer.delay === delay && timers.delete(id)) timer.fn();
    }
    await this.flush();
  } };
}

(async () => {
  const timed = harness();
  const extraction = timed.extractAudioFromVideo('video.mp4');
  const rejected = assert.rejects(extraction, /10 минут/);
  await timed.flush();
  await timed.fire(600000);
  await timed.fire(5000);
  await rejected;
  assert.equal(timed.removed.length, 0, 'timeout must not unlink a live process output');
  assert.equal(timed.activeFfmpegProcesses.size, 1);
  assert.ok(timed.spawns.some(call => call.executable === 'taskkill.exe' && call.args.join(' ') === '/PID 123 /T /F'));
  timed.children[0].emit('close', null);
  await timed.flush();
  assert.equal(timed.removed.length, 1, 'late close must clean orphan output');
  assert.equal(timed.activeFfmpegProcesses.size, 0);

  const failed = harness();
  const failedExtraction = failed.extractAudioFromVideo('video.mp4');
  const failedRejection = assert.rejects(failedExtraction, /kill failed/);
  await failed.flush();
  failed.children[0].emit('error', new Error('kill failed'));
  await failedRejection;
  assert.equal(failed.removed.length, 0);
  const shutdown = failed.stopActiveFfmpegProcesses();
  await failed.fire(5000);
  assert.equal(await shutdown, false, 'shutdown wait must be bounded');
  assert.equal(failed.activeFfmpegProcesses.size, 1);
  const closing = failed.stopActiveFfmpegProcesses();
  failed.children[0].emit('close', 1);
  assert.equal(await closing, true, 'shutdown resolves after close and cleanup');
  assert.equal(failed.removed.length, 1);

  const success = harness();
  const result = success.extractAudioFromVideo('video.mp4');
  await success.flush();
  success.children[0].emit('close', 0);
  assert.equal(await result, path.join('output', 'audio-test.flac'));
  assert.equal(success.removed.length, 0, 'successful output must survive');
  assert.equal(await success.stopActiveFfmpegProcesses(), true);
  console.log('ffmpeg lifecycle regression tests passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
