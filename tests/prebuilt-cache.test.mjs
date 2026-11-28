import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCachedPrebuilt, PREBUILT_CHUNK, PREBUILT_FORMAT } from '../node/prebuilt.mjs';
import { MemFile, sha256Hex, SnapshotStore } from '../node/persist.mjs';

const key = '1779b7baf2263ed9b05d78ae538c0480';
const data = new Uint8Array(PREBUILT_CHUNK + 19);
data.fill(0x39);
data[data.length - 1] = 0x72;
const info = {
  format: PREBUILT_FORMAT, version: 1, key, size: data.length,
  sha256: await sha256Hex(data), chunk: PREBUILT_CHUNK,
  chunks: [await sha256Hex(data.subarray(0, PREBUILT_CHUNK)), await sha256Hex(data.subarray(PREBUILT_CHUNK))],
  meta: { prebuilt: true, why: 'packaged', console: '', progress: [], generations: [null] },
};

function filesystem() {
  const files = new Map();
  const counts = { rawWrites: 0, rawTruncates: 0, rawReadSizes: [], commits: 0, aborts: 0 };
  const faults = {};
  const directory = {
    async removeEntry(name) { files.delete(name); },
    async getFileHandle(name, { create = false } = {}) {
      if (faults.lookup && name.endsWith('.json')) throw Object.assign(new Error('metadata lookup unavailable'), { name: 'NotAllowedError' });
      if (!files.has(name)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(name, new MemFile());
      }
      return {
        async createSyncAccessHandle() {
          const file = files.get(name);
          return {
            getSize: () => file.getSize(),
            read(view, options) {
              if (name.endsWith('.snap')) counts.rawReadSizes.push(view.length);
              if (faults.read && name.endsWith('.snap')) throw new Error('cache read unavailable');
              return file.read(view, options);
            },
            write(view, options) {
              if (name.endsWith('.snap')) counts.rawWrites++;
              return file.write(view, options);
            },
            truncate(size) {
              if (name.endsWith('.snap')) counts.rawTruncates++;
              return file.truncate(size);
            },
            flush: () => file.flush(), close: () => file.close(),
          };
        },
        async getFile() { return { text: async () => new TextDecoder().decode(files.get(name).bytes()) }; },
        async createWritable(options) {
          assert.equal(options.mode, 'exclusive');
          let staged;
          return {
            async write(bytes) {
              if (faults.write) throw new Error('metadata quota exhausted');
              staged = bytes.slice();
              faults.afterWrite?.();
            },
            async close() {
              if (faults.close) throw new Error('metadata commit failed');
              files.set(name, new MemFile(staged));
              counts.commits++;
            },
            async abort() { counts.aborts++; },
          };
        },
      };
    },
  };
  return { store: new SnapshotStore(directory, null), files, counts, faults };
}

async function cache({ bytes = data, meta = {} } = {}) {
  const fs = filesystem();
  await fs.store.save(key, { ...info.meta, ...meta }, bytes);
  fs.counts.rawWrites = 0;
  fs.counts.rawTruncates = 0;
  fs.counts.rawReadSizes.length = 0;
  const cached = await fs.store.loadMeta(key);
  return {
    ...fs, cached,
    check: (options = {}) => checkCachedPrebuilt(cached, info, {
      openReader: () => fs.store.openReader(key),
      writeMeta: (next, expected) => fs.store.updateMeta(key, next, { expected }),
      ...options,
    }),
  };
}

test('a current stamped packaged cache is reused without hashing or rewriting its bytes', async () => {
  const c = await cache({ meta: { prebuiltSha256: info.sha256 } });
  const result = await c.check({ digest: () => { throw new Error('should not hash a stamped cache'); } });
  assert.equal(result.reuse, true);
  assert.equal(result.verifiedChunks, 0);
  assert.deepEqual(c.counts.rawReadSizes, []);
  assert.equal(c.counts.rawWrites + c.counts.rawTruncates + c.counts.commits, 0);
});

test('an unstamped matching cache is hash-verified with bounded buffers and stamped atomically', async () => {
  const c = await cache();
  const result = await c.check();
  assert.equal(result.reuse, true);
  assert.equal(result.verifiedChunks, 2);
  assert.deepEqual(c.counts.rawReadSizes, [PREBUILT_CHUNK, 19]);
  assert.equal(c.counts.rawWrites + c.counts.rawTruncates, 0);
  assert.equal(c.counts.commits, 1);
  assert.equal((await c.store.readMeta(key)).prebuiltSha256, info.sha256);
  assert.equal(await sha256Hex(c.files.get(key + '.snap').bytes()), info.sha256);
});

test('a clean older snapshot and a different stamped digest request refresh without altering the cache', async () => {
  const older = await cache({ bytes: new Uint8Array(733) });
  assert.equal((await older.check()).reuse, false);
  assert.equal(older.counts.rawWrites + older.counts.rawTruncates + older.counts.commits, 0);
  const changed = await cache({ meta: { prebuiltSha256: 'f'.repeat(64) } });
  assert.equal((await changed.check()).reuse, false);
  assert.deepEqual(changed.counts.rawReadSizes, []);
  assert.equal((await changed.store.readMeta(key)).prebuiltSha256, 'f'.repeat(64));
});

test('a truncated packaged cache is detected both before and after metadata loading', async () => {
  const c = await cache({ meta: { prebuiltSha256: info.sha256 } });
  c.files.get(key + '.snap').truncate(7);
  assert.equal(await c.store.loadMeta(key), null);
  assert.equal((await c.store.readMeta(key)).prebuilt, true);
  const result = await c.check();
  assert.equal(result.reuse, false);
  assert.match(result.reason, /incomplete/);
  assert.equal(c.counts.rawWrites + c.counts.rawTruncates + c.counts.commits, 0);
});

test('same-size legacy corruption fails the actual chunk digest and requests refresh without stamping', async () => {
  const c = await cache();
  c.files.get(key + '.snap').write(new Uint8Array([0xff]), { at: 5 });
  const result = await c.check();
  assert.equal(result.reuse, false);
  assert.match(result.reason, /chunk 0 verification/);
  assert.equal(c.counts.commits, 0);
  assert.equal((await c.store.readMeta(key)).prebuiltSha256, undefined);
});

test('verification read failure reports unavailable and never mutates cached data', async () => {
  const c = await cache();
  c.faults.read = true;
  const result = await c.check();
  assert.equal(result.reuse, false);
  assert.equal(result.unavailable, true);
  assert.equal(c.counts.commits + c.counts.rawWrites + c.counts.rawTruncates, 0);
});

for (const stage of ['write', 'close']) {
  test(`optional stamp ${stage} failure preserves verified bytes and the previous JSON`, async () => {
    const c = await cache();
    const before = c.files.get(key + '.json').bytes();
    c.faults[stage] = true;
    const result = await c.check();
    assert.equal(result.reuse, true);
    assert.equal(result.verifiedChunks, 2);
    assert.match(result.stampError, /metadata/);
    assert.equal(c.counts.aborts, 1);
    assert.equal(c.counts.commits + c.counts.rawWrites + c.counts.rawTruncates, 0);
    assert.deepEqual(c.files.get(key + '.json').bytes(), before);
    assert.equal(await sha256Hex(c.files.get(key + '.snap').bytes()), info.sha256);
  });
}

test('manual snapshots are preserved without inspecting package metadata or reading their bytes', async () => {
  for (const prebuilt of [undefined, false]) {
    const meta = { why: 'requested', size: 733, prebuilt, prebuiltSha256: 'f'.repeat(64), console: 'private user state' };
    const result = await checkCachedPrebuilt(meta, null, {
      openReader: () => { throw new Error('must not read a manual cache'); },
      writeMeta: () => { throw new Error('must not change a manual cache'); },
    });
    assert.equal(result.reuse, true);
    assert.equal(result.manual, true);
    assert.strictEqual(result.meta, meta);
  }
});

test('incomplete or malformed manual metadata stays distinguishable from an empty cache', async () => {
  const c = await cache({ bytes: new Uint8Array([1, 2, 3]), meta: { prebuilt: false, why: 'requested' } });
  c.files.get(key + '.snap').truncate(1);
  assert.equal(await c.store.loadMeta(key), null);
  assert.equal((await c.store.readMeta(key, { strict: true })).prebuilt, false);
  c.files.set(key + '.json', new MemFile(new TextEncoder().encode('{broken')));
  assert.equal(await c.store.loadMeta(key), null);
  await assert.rejects(c.store.readMeta(key, { strict: true }), SyntaxError);
  assert.equal(c.counts.commits + c.counts.rawWrites + c.counts.rawTruncates, 0);
});

test('a concurrent manual metadata revision wins over the optional cache stamp', async () => {
  const c = await cache();
  const manual = { ...c.cached, prebuilt: false, why: 'requested', savedAt: 'new user save' };
  c.faults.afterWrite = () => c.files.set(key + '.json', new MemFile(new TextEncoder().encode(JSON.stringify(manual))));
  const result = await c.check();
  assert.equal(result.reuse, false);
  assert.equal(result.changed, true);
  assert.equal(c.counts.aborts, 1);
  assert.equal(c.counts.commits + c.counts.rawWrites + c.counts.rawTruncates, 0);
  assert.deepEqual(await c.store.readMeta(key), manual);
});

test('strict metadata lookup distinguishes access failure from a missing cache', async () => {
  const c = await cache({ meta: { prebuilt: false, why: 'requested' } });
  const original = c.files.get(key + '.json').bytes();
  c.faults.lookup = true;
  assert.equal(await c.store.loadMeta(key), null);
  await assert.rejects(c.store.readMeta(key, { strict: true }), /metadata lookup unavailable/);
  assert.deepEqual(c.files.get(key + '.json').bytes(), original);
  assert.equal(c.counts.commits + c.counts.rawWrites + c.counts.rawTruncates, 0);
});
