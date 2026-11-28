import test from 'node:test';
import assert from 'node:assert/strict';
import { MemFile, SnapshotStore } from '../node/persist.mjs';

const key = 'checkpoint-fixture';
const oldBytes = Uint8Array.of(9, 9, 9);
const newBytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
const oldMeta = { size: oldBytes.length, why: 'old' };
const newMeta = { why: 'new', generations: [null] };
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));

function fixture({ movable = true, previousBytes = oldBytes, previousMeta = oldMeta } = {}) {
  const files = new Map();
  const faults = new Map();
  const calls = [];
  const seed = (name, bytes) => files.set(name, { name, file: new MemFile(bytes), locked: false });
  seed(`${key}.snap`, previousBytes);
  seed(`${key}.json`, encode(previousMeta));
  const check = (operation, name) => {
    calls.push(`${operation}:${name}`);
    const fault = faults.get(`${operation}:${name}`);
    if (fault) throw new DOMException('injected fixture failure', fault);
  };
  const directory = {
    async getFileHandle(name, { create = false } = {}) {
      check('lookup', name);
      if (!files.has(name)) {
        if (!create) throw new DOMException('missing fixture file', 'NotFoundError');
        seed(name, new Uint8Array());
      }
      const entry = files.get(name);
      const handle = {
        async createSyncAccessHandle() {
          check('open', entry.name);
          assert.equal(entry.locked, false);
          entry.locked = true;
          let closed = false;
          const use = (operation, run) => {
            assert.equal(closed, false);
            check(operation, entry.name);
            return run();
          };
          return {
            getSize: () => use('size', () => entry.file.getSize()),
            read: (...args) => use('read', () => entry.file.read(...args)),
            write: (bytes, options) => use('write', () => {
              if (faults.has(`short:${entry.name}`)) return entry.file.write(bytes.subarray(0, bytes.length - 1), options);
              return entry.file.write(bytes, options);
            }),
            truncate: (size) => use('truncate', () => entry.file.truncate(size)),
            flush: () => use('flush', () => entry.file.flush()),
            close: () => { check('close', entry.name); closed = true; entry.locked = false; },
          };
        },
      };
      if (movable) handle.move = async (destination, name) => {
        assert.equal(destination, directory);
        check('move', entry.name);
        assert.equal(entry.locked, false);
        assert.equal(files.get(entry.name), entry);
        assert.notEqual(files.get(name)?.locked, true);
        files.delete(entry.name);
        entry.name = name;
        files.set(name, entry); // OPFS move replaces an existing destination.
      };
      return handle;
    },
    async removeEntry(name) { check('remove', name); files.delete(name); },
  };
  return {
    store: new SnapshotStore(directory, null), directory, files, faults, calls,
    bytes: (name) => files.get(`${key}.${name}`)?.file.bytes(),
    json: (name = 'json') => JSON.parse(new TextDecoder().decode(files.get(`${key}.${name}`).file.bytes())),
  };
}

async function save(f, mode) {
  if (mode === 'stream') return f.store.saveStream(key, newMeta, (write) => {
    write(newBytes.subarray(2), 2);
    write(newBytes.subarray(0, 2), 0); // Snapshot header is written last.
    return newBytes.length;
  });
  const target = await f.store.saveTarget(key);
  f.target = target;
  try {
    target.file.write(newBytes.subarray(2), { at: 2 });
    target.file.write(newBytes.subarray(0, 2), { at: 0 });
  } catch (error) {
    await target.abort(); // SaveJob aborts an incomplete stream after assembler I/O fails.
    throw error;
  }
  return target.finish(newMeta, newBytes.length);
}

const assertOldPair = (f) => {
  assert.deepEqual(f.bytes('snap'), oldBytes);
  assert.deepEqual(f.json(), oldMeta);
};

for (const mode of ['stream', 'target']) {
  test(`${mode}: stages and flushes metadata before replacing either destination`, async () => {
    const f = fixture();
    assert.equal(await save(f, mode), newBytes.length);
    assert.deepEqual(f.bytes('snap'), newBytes);
    assert.deepEqual(f.json(), { ...newMeta, size: newBytes.length });
    assert.equal(f.files.has(`${key}.new`), false);
    assert.equal(f.files.has(`${key}.new.json`), false);
    assert.deepEqual(await f.store.loadMeta(key), { ...newMeta, size: newBytes.length });
    assert.deepEqual(await f.store.readMeta(key, { strict: true }), { ...newMeta, size: newBytes.length });
    assert.deepEqual(await f.store.load(key), { meta: { ...newMeta, size: newBytes.length }, bytes: newBytes });
    assert.ok(f.calls.indexOf(`close:${key}.new.json`) < f.calls.indexOf(`move:${key}.new`));
    assert.ok(f.calls.indexOf(`move:${key}.new`) < f.calls.indexOf(`move:${key}.new.json`));
    assert.equal(f.calls.some((call) => call.startsWith('remove:')), false);
    assert.ok([...f.files.values()].every((entry) => !entry.locked));
  });

  for (const [operation, suffix, stage, kind] of [
    ['lookup', 'new', 'create staged snapshot', 'NotFoundError'],
    ['open', 'new', 'open staged snapshot', 'NotFoundError'],
    ['write', 'new', 'write staged snapshot', 'QuotaExceededError'],
    ['short', 'new', 'write staged snapshot', 'short'],
    ['flush', 'new', 'flush staged snapshot', 'QuotaExceededError'],
    ['lookup', 'new.json', 'create staged metadata', 'NotFoundError'],
    ['open', 'new.json', 'open staged metadata', 'NotFoundError'],
    ['write', 'new.json', 'write staged metadata', 'QuotaExceededError'],
    ['short', 'new.json', 'write staged metadata', 'short'],
    ['flush', 'new.json', 'flush staged metadata', 'QuotaExceededError'],
    ['move', 'new', 'replace snapshot', 'NotFoundError'],
  ]) {
    test(`${mode}: ${operation} ${suffix} failure keeps the old pair and identifies the stage`, async () => {
      const f = fixture();
      f.faults.set(`${operation}:${key}.${suffix}`, kind);
      await assert.rejects(save(f, mode), (error) => {
        assert.equal(error.name, 'SnapshotSaveError');
        assert.equal(error.snapshotStage, stage);
        if (kind !== 'short') assert.equal(error.cause.name, kind);
        return true;
      });
      assertOldPair(f);
      if (suffix === 'new.json' || operation === 'move') assert.deepEqual(f.bytes('new'), newBytes);
      if (operation === 'move') {
        assert.deepEqual(f.json('new.json'), { ...newMeta, size: newBytes.length });
        await f.target?.abort(); // Completed files remain available for explicit recovery.
        assert.deepEqual(f.bytes('new'), newBytes);
        assert.equal(await f.store.load(key), null);
        assert.equal(await f.store.loadMeta(key), null);
        await assert.rejects(f.store.readMeta(key, { strict: true }), { name: 'SnapshotSaveError', snapshotStage: 'incomplete commit' });
      }
      assert.ok([...f.files.values()].every((entry) => !entry.locked));
    });
  }

  test(`${mode}: metadata replacement failure retains the completed metadata stage`, async () => {
    const f = fixture();
    f.faults.set(`move:${key}.new.json`, 'NotFoundError');
    await assert.rejects(save(f, mode), { name: 'SnapshotSaveError', snapshotStage: 'replace metadata' });
    assert.deepEqual(f.bytes('snap'), newBytes);
    assert.deepEqual(f.json(), oldMeta);
    assert.deepEqual(f.json('new.json'), { ...newMeta, size: newBytes.length });
    assert.equal(f.files.has(`${key}.new`), false);
    await f.target?.abort();
    assert.deepEqual(f.bytes('snap'), newBytes);
    assert.deepEqual(f.json('new.json'), { ...newMeta, size: newBytes.length });
  });

  test(`${mode}: an equal-size replacement cannot reuse old factory metadata after commit failure`, async () => {
    const factoryMeta = { size: newBytes.length, why: 'factory fixture', prebuilt: true, prebuiltSha256: 'synthetic-old-stamp' };
    const f = fixture({ previousBytes: new Uint8Array(newBytes.length).fill(9), previousMeta: factoryMeta });
    f.faults.set(`move:${key}.new.json`, 'NotFoundError');
    await assert.rejects(save(f, mode), { snapshotStage: 'replace metadata' });
    assert.deepEqual(f.bytes('snap'), newBytes);
    assert.deepEqual(f.json(), factoryMeta);
    assert.equal(await f.store.load(key), null);
    assert.equal(await f.store.loadMeta(key), null);
    assert.equal(await f.store.readMeta(key), null);
    await assert.rejects(f.store.readMeta(key, { strict: true }), (error) => {
      assert.equal(error.name, 'SnapshotSaveError');
      assert.equal(error.snapshotStage, 'incomplete commit');
      assert.match(error.message, /recover the staged snapshot commit/);
      return true;
    });
    assert.deepEqual(f.json('new.json'), { ...newMeta, size: newBytes.length });
  });

  test(`${mode}: fallback without OPFS move still saves successfully`, async () => {
    const f = fixture({ movable: false });
    assert.equal(await save(f, mode), newBytes.length);
    assert.deepEqual(f.bytes('snap'), newBytes);
    assert.deepEqual(f.json(), { ...newMeta, size: newBytes.length });
  });
}

test('deferred abort removes an incomplete stage while preserving the old pair', async () => {
  const f = fixture();
  const target = await f.store.saveTarget(key);
  target.file.write(Uint8Array.of(1), { at: 0 });
  await target.abort();
  assert.equal(f.files.has(`${key}.new`), false);
  assertOldPair(f);
});

function storageFixture(t, directory) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const state = { directory, rootCalls: 0, directoryCalls: 0, failAt: null };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { async getDirectory() {
      state.rootCalls++;
      if (state.failAt === 'root') throw new DOMException('fixture root unavailable', 'NotFoundError');
      return { async getDirectoryHandle(name, options) {
        state.directoryCalls++;
        assert.equal(name, 'fixture-snapshots');
        assert.deepEqual(options, { create: true });
        if (state.failAt === 'directory') throw new DOMException('fixture directory unavailable', 'NotAllowedError');
        return state.directory;
      } };
    } } },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
  return state;
}

for (const mode of ['stream', 'target']) {
  test(`${mode}: an OPFS store reacquires its directory after eviction without losing pending guards`, async (t) => {
    let staleLookups = 0;
    const stale = { async getFileHandle() {
      staleLookups++;
      throw new DOMException('fixture directory evicted', 'NotFoundError');
    } };
    const storage = storageFixture(t, stale);
    const store = await SnapshotStore.opfs('fixture-snapshots');
    assert.equal(await store.loadMeta(key), null);
    assert.equal(staleLookups, 2); // Missing marker, then missing metadata on the detached handle.
    const fresh = fixture();
    fresh.files.clear(); // The origin's evicted cache has no old checkpoint files.
    storage.directory = fresh.directory;
    fresh.store = store;
    assert.equal(await save(fresh, mode), newBytes.length);
    assert.equal(storage.rootCalls, 2);
    assert.equal(storage.directoryCalls, 2);
    assert.equal(staleLookups, 2);
    assert.deepEqual(await store.load(key), { meta: { ...newMeta, size: newBytes.length }, bytes: newBytes });
    fresh.faults.set(`move:${key}.new.json`, 'NotFoundError');
    await assert.rejects(save(fresh, mode), { snapshotStage: 'replace metadata' });
    assert.equal(await store.load(key), null);
    assert.equal(await store.loadMeta(key), null);
    await assert.rejects(store.readMeta(key, { strict: true }), { snapshotStage: 'incomplete commit' });
  });

  for (const failAt of ['root', 'directory']) {
    test(`${mode}: failed ${failAt} refresh leaves completed staging files untouched`, async (t) => {
      const f = fixture();
      f.faults.set(`move:${key}.new`, 'NotFoundError');
      await assert.rejects(save(f, mode), { snapshotStage: 'replace snapshot' });
      const stagedMeta = f.bytes('new.json');
      const storage = storageFixture(t, f.directory);
      f.store = await SnapshotStore.opfs('fixture-snapshots');
      storage.failAt = failAt;
      const callsBefore = f.calls.length;
      await assert.rejects(save(f, mode), (error) => {
        assert.equal(error.snapshotStage, 'reacquire snapshot directory');
        assert.equal(error.cause.name, failAt === 'root' ? 'NotFoundError' : 'NotAllowedError');
        return true;
      });
      assert.equal(f.calls.length, callsBefore);
      assertOldPair(f);
      assert.deepEqual(f.bytes('new'), newBytes);
      assert.deepEqual(f.bytes('new.json'), stagedMeta);
    });
  }
}

test('direct-constructor and memory stores do not depend on navigator storage', async (t) => {
  const storage = storageFixture(t, null);
  storage.failAt = 'root';
  for (const mode of ['stream', 'target']) {
    await save(fixture(), mode);
    const memory = { store: SnapshotStore.memory() };
    await save(memory, mode);
    assert.deepEqual((await memory.store.load(key)).bytes, newBytes);
  }
  assert.equal(storage.rootCalls, 0);
});
