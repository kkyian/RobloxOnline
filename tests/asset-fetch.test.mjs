import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createChunkFetch } from '../app/asset-fetch.mjs';
import { downloadPrebuilt, PREBUILT_CHUNK } from '../node/prebuilt.mjs';
import { MemFile, sha256Hex } from '../node/persist.mjs';

const BASE = 'https://assets.example.test/';
const flush = async () => { for (let n = 0; n < 5; n++) await setImmediate(); };
async function fixture(data, load, options = {}) {
  const ids = await Promise.all(data.map(sha256Hex));
  const calls = [], signals = [];
  const objects = Object.fromEntries(ids.map((id, n) => [id, { path: `objects/${id}`, shard: 0, size: data[n].length, encoding: options.encoding ?? 'identity' }]));
  const files = Object.fromEntries(ids.map((id, n) => [`${n}.bin`, { size: data[n].length, chunkSize: data[n].length, chunks: [id], sha256: id }]));
  if (options.wholeFile) files['whole.snap'] = options.wholeFile(ids);
  const index = { format: 'pages-chunk-assets', version: 1, shards: ['./'], files, objects };
  const fetch = await createChunkFetch(`${BASE}index.json`, {
    inactivityMs: 30, cacheBytes: options.cacheBytes ?? 1024,
    fetch: async (url, init) => {
      if (String(url) === `${BASE}index.json`) return Response.json(index);
      const id = String(url).split('/').at(-1);
      const n = ids.indexOf(id);
      assert(n >= 0);
      calls.push(n); signals.push(init.signal);
      return load(n, init.signal, calls.filter((value) => value === n).length);
    },
  });
  const read = async (name, init) => new Uint8Array(await (await fetch(`${BASE}${name}`, init)).arrayBuffer());
  return { fetch, read, calls, signals, ids };
}

test('stalled response headers abort, release all load slots, and clear shared pending state', async (t) => {
  const data = Array.from({ length: 5 }, (_, n) => Uint8Array.of(n + 1));
  const h = await fixture(data, (n, _signal, attempt) => n < 4 && attempt === 1 ? new Promise(() => {}) : new Response(data[n]));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = Array.from({ length: 4 }, (_, n) => assert.rejects(h.read(`${n}.bin`), { name: 'TimeoutError' }));
  await flush();
  const waiting = h.read('4.bin');
  await flush();
  assert.deepEqual(h.calls, [0, 1, 2, 3], 'fifth load waits behind the four active slots');
  t.mock.timers.tick(30);
  await Promise.all(failed);
  assert.deepEqual(await waiting, data[4]);
  assert(h.signals.slice(0, 4).every((signal) => signal.aborted));
  assert.deepEqual(await h.read('0.bin'), data[0], 'a later range can fetch the formerly stuck object again');
  assert.deepEqual(h.calls, [0, 1, 2, 3, 4, 0]);
});

test('a stalled response body aborts and is cancelled before a fresh request recovers', async (t) => {
  const data = [Uint8Array.of(1, 2, 3)];
  let cancelled = 0;
  const h = await fixture(data, (_n, _signal, attempt) => attempt === 1 ? new Response(new ReadableStream({
    start(controller) { controller.enqueue(data[0].subarray(0, 1)); },
    cancel() { cancelled++; },
  })) : new Response(data[0]));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = assert.rejects(h.read('0.bin'), { name: 'TimeoutError' });
  await flush();
  t.mock.timers.tick(30);
  await failed;
  await flush();
  assert.equal(h.signals[0].aborted, true);
  assert.equal(cancelled, 1);
  assert.deepEqual(await h.read('0.bin'), data[0]);
  assert.equal(h.calls.length, 2);
});

test('late queued progress cannot rearm an inactivity timer after timeout cleanup', async (t) => {
  const data = [Uint8Array.of(1, 2)];
  const h = await fixture(data, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(data[0].subarray(0, 1)); },
    cancel() { return new Promise(() => {}); }, // Cancellation itself may stall.
  })));
  const OriginalTransformStream = globalThis.TransformStream;
  let observeRaw;
  t.mock.method(globalThis, 'TransformStream', function (transformer) {
    observeRaw = transformer;
    return new OriginalTransformStream(transformer);
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = globalThis.setTimeout;
  let timers = 0;
  t.mock.method(globalThis, 'setTimeout', (...args) => { timers++; return schedule(...args); });
  const failed = assert.rejects(h.read('0.bin'), { name: 'TimeoutError' });
  await flush();
  t.mock.timers.tick(30);
  await failed;
  const before = timers;
  // Model a raw transform already queued when the timeout cancelled its
  // pipeline. It must not keep a timer alive after the load slot was freed.
  observeRaw.transform(Uint8Array.of(2), { enqueue() {} });
  assert.equal(timers, before);
  assert.equal(h.signals[0].aborted, true);
});

test('healthy slow body chunks extend inactivity deadlines beyond the total transfer time', async (t) => {
  const data = [Uint8Array.of(1, 2, 3, 4, 5)];
  let body;
  const h = await fixture(data, () => new Response(new ReadableStream({ start(controller) { body = controller; } })));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = h.read('0.bin');
  await flush();
  for (const byte of data[0]) {
    t.mock.timers.tick(20);
    body.enqueue(Uint8Array.of(byte));
    await flush();
  }
  body.close();
  assert.deepEqual(await result, data[0]);
  assert.equal(h.signals[0].aborted, false);
  assert.equal(h.calls.length, 1);
});

test('oversized and corrupt objects never enter cache; validated ranges and HEAD stay intact', async () => {
  const data = [Uint8Array.of(1, 2, 3)];
  let cancelled = 0;
  const h = await fixture(data, (_n, _signal, attempt) => {
    if (attempt === 1) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3, 4)); },
      cancel() { cancelled++; },
    }));
    return new Response(attempt === 2 ? Uint8Array.of(9, 9, 9) : data[0]);
  });
  assert.equal((await h.fetch(`${BASE}0.bin`, { method: 'HEAD' })).status, 200);
  assert.equal(h.calls.length, 0);
  await assert.rejects(h.read('0.bin'), /Wrong asset chunk size/);
  await flush();
  assert.equal(cancelled, 1);
  assert.equal(h.signals[0].aborted, true);
  await assert.rejects(h.read('0.bin'), /SHA-256/);
  const response = await h.fetch(`${BASE}0.bin`, { headers: { Range: 'bytes=1-2' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Range'), 'bytes 1-2/3');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), data[0].subarray(1));
  assert.deepEqual(await h.read('0.bin'), data[0]);
  assert.equal(h.calls.length, 3, 'only the validated object can satisfy the cache hit');
});

test('slow gzip input extends deadlines even before decoded output is available', async (t) => {
  const data = [new TextEncoder().encode('synthetic compressed asset '.repeat(20))];
  const compressed = new Uint8Array(await new Response(new Blob(data).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let body;
  const h = await fixture(data, () => new Response(new ReadableStream({ start(controller) { body = controller; } })), { encoding: 'gzip' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = h.read('0.bin');
  await flush();
  // These bytes do not even complete the gzip header, so decoded progress
  // alone would time out despite the healthy incoming compressed stream.
  for (let n = 0; n < 5; n++) {
    t.mock.timers.tick(20);
    body.enqueue(compressed.subarray(n, n + 1));
    await flush();
  }
  body.enqueue(compressed.subarray(5));
  body.close();
  assert.deepEqual(await result, data[0]);
  assert.equal(h.signals[0].aborted, false);
});

test('a timed-out asset resumes snapshot download after its verified chunk without rewriting it', async (t) => {
  const data = [new Uint8Array(PREBUILT_CHUNK).fill(7), new Uint8Array(PREBUILT_CHUNK).fill(8)];
  const h = await fixture(data, (n, _signal, attempt) => n === 1 && attempt === 1 ? new Promise(() => {}) : new Response(data[n]), {
    cacheBytes: 0,
    wholeFile: (ids) => ({ size: 2 * PREBUILT_CHUNK, chunkSize: PREBUILT_CHUNK, chunks: ids, sha256: 'synthetic-file' }),
  });
  const info = { size: 2 * PREBUILT_CHUNK, chunks: h.ids, sha256: 'synthetic-resume-id' };
  const file = new MemFile();
  const writes = [], resumes = [];
  const originalWrite = file.write.bind(file);
  file.write = (bytes, options) => { writes.push(options.at); return originalWrite(bytes, options); };
  let firstVerified;
  const verified = new Promise((resolve) => { firstVerified = resolve; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const download = downloadPrebuilt(info, `${BASE}whole.snap`, file, {
    fetch: h.fetch,
    saveResume: async (state) => { resumes.push(state.verified); if (state.verified === 1) firstVerified(); },
  });
  await verified;
  t.mock.timers.tick(30);
  await flush();
  t.mock.timers.tick(500); // Existing downloader's bounded first retry delay.
  const result = await download;
  assert.equal(result.retries, 1);
  assert.deepEqual(resumes, [1, 2]);
  assert.deepEqual(writes, [0, PREBUILT_CHUNK]);
  assert.deepEqual(h.calls, [0, 1, 1]);
  assert.equal(file.getSize(), info.size);
  assert.deepEqual(file.bytes().subarray(PREBUILT_CHUNK), data[1]);
});
