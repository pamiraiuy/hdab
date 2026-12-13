// Бюджет восстановления Opus-конвейера: MAX_OPUS_RECOVERY_ATTEMPTS
// ограничивает ПОСЛЕДОВАТЕЛЬНЫЕ неудачи, успешное восстановление обнуляет
// счётчик. Прежний таймер «стабильности» обнулял его через 30 с, поэтому в
// долгой сессии восстановление циклилось вечно, а терминальная opusError
// наступала только при серии сбоев быстрее 30 секунд.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..', '..');
const voiceSource = fs.readFileSync(path.join(root, 'src/domains/discord-voice.js'), 'utf8');
const constantsSource = fs.readFileSync(path.join(root, 'src/constants.js'), 'utf8');

// Значение берём из исходника: иначе тест слепнет к его изменению.
const MAX_ATTEMPTS = Number(constantsSource.match(/const MAX_OPUS_RECOVERY_ATTEMPTS = (\d+);/)[1]);
// Срез createOpusPipeline собирает энкодер из общих констант: разделители
// разрядов (48_000) убираем перед Number.
const constantOf = name => Number(
  constantsSource.match(new RegExp(`const ${name} = ([^;]+);`))[1].replace(/_/g, '')
);
const PCM_CONSTANTS = {
  SAMPLE_RATE: constantOf('SAMPLE_RATE'),
  CHANNELS: constantOf('CHANNELS'),
  OPUS_FRAME_SAMPLES: constantOf('OPUS_FRAME_SAMPLES'),
  PCM_FRAME_BYTES: constantOf('PCM_FRAME_BYTES')
};

// Нарезка исходника с проверкой границ: переименованный маркер роняет тест,
// а не оставляет пустой срез, который исполняется вхолостую.
function block(start, end) {
  const from = voiceSource.indexOf(start);
  const to = voiceSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing source boundaries in discord-voice: ${start}`);
  return voiceSource.slice(from, to);
}
const recoveryCode = block('function createOpusPipeline(', 'function disconnectDiscord(');

function harness() {
  const patches = [];
  const timers = new Map();
  let nextTimer = 0;
  let encoderConstructions = 0;
  let encoderShouldThrow = false;

  class FakeEncoder extends EventEmitter {
    constructor(options) {
      super();
      encoderConstructions += 1;
      if (encoderShouldThrow) throw new Error('encoder init failed');
      this.options = options;
      this.destroyed = false;
    }
    destroy() { this.destroyed = true; }
    write() { return true; }
  }
  // Домен принимает только нативный бэкенд: заглушка обязана выглядеть как он.
  FakeEncoder.type = '@discordjs/opus';

  const player = { state: { status: 'playing' }, play() {}, pause() {} };
  const connection = { state: { status: 'ready' } };

  const context = vm.createContext({
    console: { error() {}, warn() {}, info() {} },
    MAX_OPUS_RECOVERY_ATTEMPTS: MAX_ATTEMPTS,
    ...PCM_CONSTANTS,
    VoiceConnectionStatus: { Ready: 'ready' },
    publishDiscordState: patch => patches.push(patch),
    setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    prism: { opus: { Encoder: FakeEncoder } },
    createAudioResource: (encoder, options) => ({ encoder, options }),
    StreamType: { Opus: 'opus' },
    disposeOpusPipeline() {},
    getIdleState: () => ({ suspended: false }),
    // Состояние сессии: срез берёт только функции, объявления даёт песочница.
    audioPlayer: player,
    voiceConnection: connection,
    // Настройка кодека вырезана вместе с createOpusPipeline-проверкой:
    // профиль Opus проверяется отдельным набором test-opus-encoder-config.cjs.
    configureOpusEncoder() {},
    discordDisconnecting: false,
    opusPipelineRecoveryTimer: null,
    opusPipelineRecoveryAttempts: 0,
    opusPipelineGeneration: 0,
    firstPcmFrameLogged: false,
    opusEncoder: null,
    opusStream: null,
    currentChannel: { id: 'channel', name: 'Test' }
  });

  vm.runInContext(recoveryCode, context);
  const run = code => vm.runInContext(code, context);
  const fireNext = () => {
    const first = timers.keys().next();
    assert.equal(first.done, false, 'a recovery timer must be armed');
    const callback = timers.get(first.value);
    timers.delete(first.value);
    callback();
  };

  return {
    patches,
    timers,
    connection,
    get attempts() { return run('opusPipelineRecoveryAttempts'); },
    constructions: () => encoderConstructions,
    failWith: reason => run(`scheduleOpusPipelineRecovery(${JSON.stringify(reason)})`),
    setEncoderThrowing: value => { encoderShouldThrow = value; },
    createPipeline: () => run('createOpusPipeline()'),
    fireNext
  };
}

test('three consecutive failed recoveries end in a terminal opusError', () => {
  const h = harness();
  h.setEncoderThrowing(true);
  h.failWith('pipeline error');
  assert.equal(h.timers.size, 1, 'the first failure arms one retry');

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    h.fireNext();
    assert.equal(h.attempts, attempt);
    if (attempt < MAX_ATTEMPTS) {
      assert.equal(h.timers.size, 1, `failed attempt ${attempt} arms the next backoff`);
    }
  }

  assert.equal(h.timers.size, 0, 'an exhausted budget arms nothing');
  assert.equal(h.constructions(), MAX_ATTEMPTS, 'exactly the budget of encoder attempts');
  assert.equal(h.patches.at(-1).code, 'opusError');
  assert.equal(h.patches.at(-1).phase, 'error');
  assert.equal(h.patches.at(-1).audio, 'failed');
});

test('a confirmed recovery resets the budget for the next failure', () => {
  const h = harness();
  h.setEncoderThrowing(true);
  h.failWith('first failure');
  h.fireNext();
  assert.equal(h.attempts, 1);

  // Восстановление удаёсь, голосовое соединение Ready: конвейер подтверждён.
  h.setEncoderThrowing(false);
  h.fireNext();
  assert.equal(h.patches.at(-1).code, 'audioChannelRestored');
  assert.equal(h.patches.at(-1).audio, 'ok');
  assert.equal(h.attempts, 0, 'a confirmed pipeline resets the budget');
  assert.equal(h.timers.size, 0, 'a successful recovery arms nothing else');

  // Новый сбой получает полный бюджет, а не остаток старого счёта.
  h.setEncoderThrowing(true);
  h.failWith('later failure');
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    assert.equal(h.timers.size, 1);
    h.fireNext();
    assert.equal(h.attempts, attempt);
  }
  assert.equal(h.patches.at(-1).code, 'opusError');
  assert.equal(h.constructions(), MAX_ATTEMPTS + 2, 'one failed, one restored, then the full budget');
});

test('a healthy pipeline arms no stability timer', () => {
  const h = harness();
  h.createPipeline();
  assert.equal(h.timers.size, 0, 'a fresh pipeline must not arm a reset timer');
  assert.equal(h.attempts, 0);
  assert.equal(h.patches.length, 0, 'creation alone publishes nothing');
});

test('a recovery while voice is not Ready keeps the budget spent', () => {
  const h = harness();
  h.connection.state = { status: 'connecting' };
  h.failWith('transport flapping');
  h.fireNext();
  assert.equal(h.patches.at(-1).code, 'voiceConnecting');
  assert.equal(h.patches.at(-1).audio, 'recovering');
  assert.equal(h.attempts, 1, 'an unconfirmed pipeline does not reset the counter');
  assert.equal(h.timers.size, 0, 'nothing reschedules until the next failure');
});