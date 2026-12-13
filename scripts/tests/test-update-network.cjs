// Сетевой путь обновлений компонентов: requestOnce / followRedirects /
// downloadFileTo нарезаются из domains/updates-network.js и исполняются в vm
// с фейковым https. Регрессии: (1) response без слушателя 'error' — на
// редиректе/не-200 тело лишь resume() и бросается ошибка, и обрыв сокета после
// этого давал бы unhandled 'error' (uncaughtException); (2) при ошибке записи
// writeStream сокет ответа должен закрываться сразу, а не висеть до таймаута
// запроса. Плюс пины рабочих путей: https-редирект, checksum, mid-download error.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../../src/domains/updates-network.js'), 'utf8');
const start = source.indexOf('// --- Network helpers ---');
const end = source.indexOf('module.exports = {');
assert.ok(start >= 0 && end > start, 'network helpers slice not found in updates-network.js');
const slice = source.slice(start, end);

class FakeResponse extends EventEmitter {
  constructor(statusCode, headers = {}) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
    this.resumed = false;
    this.destroyed = false;
  }
  resume() { this.resumed = true; return this; }
  pause() { return this; }
  destroy() { this.destroyed = true; this.emit('close'); return this; }
}

// Тело успешного ответа readText читает через async-итератор, поэтому ему
// нужен настоящий Readable, а не EventEmitter.
class FakeTextResponse extends Readable {
  constructor(statusCode, headers, chunks) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
    this.chunks = chunks;
  }
  _read() {
    for (const chunk of this.chunks) this.push(chunk);
    this.push(null);
  }
}

// handler(url, options, request, responseCallback) вызывается из request.end().
function makeHarness(handler, overrides = {}) {
  const https = {
    request(url, options, callback) {
      const request = new EventEmitter();
      request.url = url;
      request.destroyed = false;
      request.setTimeout = () => {};
      request.end = () => handler(url, options, request, callback);
      request.destroy = error => {
        request.destroyed = true;
        if (error) request.emit('error', error);
      };
      return request;
    }
  };
  const sandbox = {
    https, crypto, fs, path, URL, Buffer, console,
    setTimeout, clearTimeout,
    ...overrides
  };
  vm.runInNewContext(`
const activeRequests = new Set();
const USER_AGENT = 'hdab-test';
const shutdownStarted = () => false;
${slice}
this.requestOnce = requestOnce;
this.followRedirects = followRedirects;
this.readText = readText;
this.parseRetryAfterMs = parseRetryAfterMs;
this.downloadFileTo = downloadFileTo;
`, sandbox);
  return sandbox;
}

test('a discarded 404 response cannot raise an unhandled error after a socket reset', async () => {
  const response = new FakeResponse(404, {});
  let capturedRequest = null;
  const h = makeHarness((_url, _options, request, callback) => {
    capturedRequest = request;
    callback(response);
  });
  await assert.rejects(h.followRedirects('https://updates.example.invalid/file'), /HTTP 404/);
  assert.equal(response.resumed, true, 'the body is drained before the HTTP error is thrown');
  // Без слушателя 'error' у response этот emit бросил бы uncaught exception.
  response.emit('error', new Error('read ECONNRESET'));
  assert.equal(capturedRequest.destroyed, true, 'a late error on the discarded response destroys the request');
});

test('a redirect to plain HTTP is refused', async () => {
  const h = makeHarness((_url, _options, _request, callback) => {
    callback(new FakeResponse(302, { location: 'http://insecure.example/x' }));
  });
  await assert.rejects(h.followRedirects('https://updates.example.invalid/a'), /Only HTTPS/);
});

test('an HTTPS redirect is followed to the final 200', async () => {
  let calls = 0;
  const h = makeHarness((_url, _options, _request, callback) => {
    calls += 1;
    if (calls === 1) callback(new FakeResponse(302, { location: 'https://cdn.example.invalid/f' }));
    else callback(new FakeResponse(200, {}));
  });
  const result = await h.followRedirects('https://updates.example.invalid/a');
  assert.equal(calls, 2);
  assert.equal(result.finalUrl, 'https://cdn.example.invalid/f');
  assert.equal(result.statusCode, 200);
});

test('an allowlist rejects an untrusted initial HTTPS host', async () => {
  let calls = 0;
  const h = makeHarness(() => { calls += 1; });
  await assert.rejects(
    h.followRedirects('https://attacker.example.invalid/file', {
      allowedHosts: new Set(['github.com', 'release-assets.githubusercontent.com'])
    }),
    /host is not trusted/
  );
  assert.equal(calls, 0, 'untrusted hosts are rejected before opening a request');
});

test('an allowlist rejects a redirect to an untrusted HTTPS host', async () => {
  let calls = 0;
  const h = makeHarness((_url, _options, _request, callback) => {
    calls += 1;
    callback(new FakeResponse(302, { location: 'https://attacker.example.invalid/payload' }));
  });
  await assert.rejects(
    h.followRedirects('https://github.com/yt-dlp/yt-dlp/releases/latest', {
      allowedHosts: new Set(['github.com', 'release-assets.githubusercontent.com'])
    }),
    /host is not trusted/
  );
  assert.equal(calls, 1, 'the redirected untrusted host is never requested');
});

test('a busy HTTP status is reported as a busy source, not as a network outage', async () => {
  const h = makeHarness((_url, _options, _request, callback) => {
    callback(new FakeResponse(503, { 'retry-after': '600' }));
  });
  await assert.rejects(h.followRedirects('https://updates.example.invalid/a'), error => {
    assert.equal(error.code, 'updatesSourceBusy');
    assert.equal(error.statusCode, 503);
    assert.equal(error.retryAfterMs, 600000);
    return true;
  });
});

test('Retry-After accepts seconds and HTTP dates instead of breaking the check', () => {
  const h = makeHarness(() => {});
  assert.equal(h.parseRetryAfterMs({ 'retry-after': '7' }), 7000);
  assert.equal(h.parseRetryAfterMs({ 'retry-after': 'not-a-date' }), 0);
  assert.equal(h.parseRetryAfterMs({}), 0);
  const dateMs = h.parseRetryAfterMs({
    'retry-after': new Date(Date.now() + 90_000).toUTCString()
  });
  assert.ok(dateMs > 80_000 && dateMs <= 90_000, `unexpected HTTP-date delay: ${dateMs}`);
});

test('readText retries a busy source and returns the payload', async () => {
  let calls = 0;
  const h = makeHarness((_url, _options, _request, callback) => {
    calls += 1;
    if (calls === 1) {
      callback(new FakeResponse(503, { 'retry-after': '1' }));
      return;
    }
    callback(new FakeTextResponse(200, {}, [Buffer.from('9.1')]));
  }, {
    setTimeout: (handler, _ms) => setImmediate(handler)
  });
  assert.equal(await h.readText('https://updates.example.invalid/ffmpeg.7z.ver'), '9.1');
  assert.equal(calls, 2);
});

test('readText backs off no longer than the cap and fails with the busy code', async () => {
  const waits = [];
  let calls = 0;
  const h = makeHarness((_url, _options, _request, callback) => {
    calls += 1;
    callback(new FakeResponse(503, { 'retry-after': '600' }));
  }, {
    setTimeout: (handler, ms) => { waits.push(ms); setImmediate(handler); }
  });
  await assert.rejects(h.readText('https://updates.example.invalid/ffmpeg.7z.ver'), error => {
    assert.equal(error.code, 'updatesSourceBusy');
    assert.equal(error.statusCode, 503);
    return true;
  });
  assert.equal(calls, 3, 'the initial request plus two retries');
  assert.deepEqual(waits, [8000, 8000], 'Retry-After is honored but capped');
});

test('downloadFileTo writes the verified payload and reports progress', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-update-net-'));
  try {
    const destination = path.join(dir, 'yt-dlp.exe');
    const payload = Buffer.from('fake yt-dlp binary payload');
    const checksum = crypto.createHash('sha256').update(payload).digest('hex');
    const response = new FakeResponse(200, { 'content-length': String(payload.length) });
    const h = makeHarness((_url, _options, _request, callback) => {
      callback(response);
      setImmediate(() => {
        response.emit('data', payload);
        response.emit('end');
      });
    });
    const progress = [];
    await h.downloadFileTo('https://cdn.example.invalid/yt-dlp.exe', destination, {
      algorithm: 'sha256',
      expectedChecksum: checksum,
      minimumBytes: 1,
      onProgress: value => progress.push(value)
    });
    assert.deepEqual(fs.readFileSync(destination), payload);
    assert.ok(progress.length >= 1, 'progress callbacks fired');
    assert.ok(progress.every(p => p.percent <= 99), 'percent is capped below 100 until the file is verified');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a response without content-length reports progress at most once per megabyte', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-update-net-'));
  try {
    const destination = path.join(dir, 'yt-dlp.exe');
    const response = new FakeResponse(200, {});
    const h = makeHarness((_url, _options, _request, callback) => {
      callback(response);
      setImmediate(() => {
        for (let i = 0; i < 8; i += 1) response.emit('data', Buffer.alloc(64));
        response.emit('end');
      });
    });
    const progress = [];
    await h.downloadFileTo('https://cdn.example.invalid/yt-dlp.exe', destination, {
      minimumBytes: 1,
      onProgress: value => progress.push(value)
    });
    assert.equal(progress.length, 1, '512 bytes stay inside one megabyte bucket');
    assert.equal(progress[0].percent, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a checksum mismatch rejects and removes the partial file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-update-net-'));
  try {
    const destination = path.join(dir, 'ffmpeg.7z');
    const payload = Buffer.from('tampered archive');
    const response = new FakeResponse(200, { 'content-length': String(payload.length) });
    const h = makeHarness((_url, _options, _request, callback) => {
      callback(response);
      setImmediate(() => {
        response.emit('data', payload);
        response.emit('end');
      });
    });
    await assert.rejects(
      h.downloadFileTo('https://cdn.example.invalid/ffmpeg.7z', destination, {
        algorithm: 'sha256',
        expectedChecksum: '0'.repeat(64),
        minimumBytes: 1
      }),
      /checksum mismatch/
    );
    assert.equal(fs.existsSync(destination), false, 'the mismatching file is deleted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed write stream also closes the response socket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-update-net-'));
  try {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const destination = path.join(blocker, 'dl.bin'); // ENOTDIR при open
    const response = new FakeResponse(200, { 'content-length': '1024' });
    const h = makeHarness((_url, _options, _request, callback) => {
      callback(response);
      setImmediate(() => response.emit('data', Buffer.alloc(64)));
    });
    await assert.rejects(
      h.downloadFileTo('https://cdn.example.invalid/f', destination, { minimumBytes: 1 }),
      /ENOENT|ENOTDIR|not a directory/i
    );
    assert.equal(response.destroyed, true, 'a failed write must not leave the socket hanging until the request timeout');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a socket error mid-download rejects with that error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdab-update-net-'));
  try {
    const destination = path.join(dir, 'yt-dlp.exe');
    const response = new FakeResponse(200, { 'content-length': '1024' });
    const h = makeHarness((_url, _options, _request, callback) => {
      callback(response);
      setImmediate(() => {
        response.emit('data', Buffer.alloc(64));
        response.emit('error', new Error('socket hangup'));
      });
    });
    await assert.rejects(
      h.downloadFileTo('https://cdn.example.invalid/yt-dlp.exe', destination, { minimumBytes: 1 }),
      /socket hangup/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
