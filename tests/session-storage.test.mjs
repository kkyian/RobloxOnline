import test from 'node:test';
import assert from 'node:assert/strict';
import { guestLaunchUrl } from '../node/gateway-url.mjs';
import { sessionStorageOptions, snapshotStorageKind, snapshotSavesAllowed, temporarySession } from '../node/session-storage.mjs';
import { SnapshotStore, sha256Hex } from '../node/persist.mjs';
import { downloadPrebuilt, PREBUILT_CHUNK } from '../node/prebuilt.mjs';

test('only temporary=1 crosses the launcher boundary, without forwarding build controls', () => {
  for (const value of [null, '', '0', 'true', '1']) {
    const page = new URL('https://example.test/RobloxOnline/?prepare=1&buildToken=private&snapshot=0');
    if (value !== null) page.searchParams.set('temporary', value);
    const launch = guestLaunchUrl(page.href);
    assert.equal(temporarySession(launch.searchParams), value === '1');
    assert.equal(launch.searchParams.get('temporary'), value === '1' ? '1' : null);
    assert.equal(launch.searchParams.has('prepare'), false);
    assert.equal(launch.searchParams.has('buildToken'), false);
    assert.equal(launch.searchParams.has('snapshot'), false);
  }
});

test('temporary storage disables every OPFS consumer but retains the prepared snapshot path', () => {
  const original = { temporary: true, opfs: true, persist: true, snapshot: true };
  const config = { ...original, ...sessionStorageOptions(original) };
  assert.equal(config.opfs, false);
  assert.equal(config.persist, false);
  assert.equal(snapshotStorageKind(config), 'memory');
  assert.equal(snapshotSavesAllowed(config), false);
  assert.equal(original.opfs, true);
  assert.equal(snapshotStorageKind({ ...config, snapshot: false }), null);
});

test('normal storage selections and the prepare-mode save guard are unchanged', () => {
  for (const opfs of [false, true]) for (const persist of [false, true]) {
    const config = { snapshot: true, opfs, persist };
    assert.deepEqual(sessionStorageOptions(config), { temporary: false, opfs, persist });
    assert.equal(snapshotStorageKind(config), opfs ? 'opfs' : null);
    assert.equal(snapshotSavesAllowed(config), true);
    assert.equal(snapshotSavesAllowed({ ...config, prepare: true }), false);
  }
});

test('temporary download reserves one backing buffer across chunk flushes and finalization', async () => {
  const files = new Map();
  const store = new SnapshotStore(null, files);
  const target = await store.downloadTarget('factory', { temporary: true, size: 9000 });
  target.file.write(new Uint8Array([1, 2, 3]), { at: 0 });
  target.file.flush();
  const first = files.get('factory.snap');
  assert.equal(first.buffer.byteLength, 9000);
  target.file.write(new Uint8Array([4, 5, 6]), { at: 8997 });
  target.file.flush();
  assert.equal(files.get('factory.snap').buffer, first.buffer);
  assert.equal(await target.finish({ prebuilt: true }), 9000);
  assert.equal(files.get('factory.snap').buffer, first.buffer);
  assert.equal((await store.loadMeta('factory')).size, 9000);
  assert.equal(files.has('factory.part.json'), false);
});

test('verified factory download restores by streaming and can release its memory cache', async () => {
  const source = Uint8Array.from({ length: 8193 }, (_, i) => i * 17 & 255);
  const sum = await sha256Hex(source);
  const info = { size: source.length, chunk: PREBUILT_CHUNK, chunks: [sum], sha256: sum };
  const store = SnapshotStore.memory();
  const target = await store.downloadTarget('factory', { temporary: true, size: source.length });
  let requests = 0;
  await downloadPrebuilt(info, 'https://example.test/factory.snap', target.file, {
    saveResume: target.saveResume,
    fetch: async () => { requests++; return new Response(source); },
  });
  await target.finish({ prebuilt: true });
  const reader = await store.openReader('factory');
  const restored = new Uint8Array(reader.size);
  try {
    // Stand in for the runtime's nonsequential stream requests, including its header.
    for (const [at, length] of [[4096, 4097], [0, 4096]]) reader.readAt(restored.subarray(at, at + length), at);
  } finally { reader.close(); }
  assert.equal(requests, 1);
  assert.deepEqual(restored, source);
  await store.remove('factory');
  assert.equal(await store.loadMeta('factory'), null);
});

test('temporary preallocation rejects invalid sizes and an OPFS store before touching files', async () => {
  const store = SnapshotStore.memory();
  for (const size of [0, -1, 1.5, NaN, Infinity, 0x80000000]) {
    await assert.rejects(store.downloadTarget('factory', { temporary: true, size }), /below 2 GiB/);
  }
  const opfs = new SnapshotStore({ getFileHandle() { assert.fail('OPFS must not be touched'); } }, null);
  await assert.rejects(opfs.downloadTarget('factory', { temporary: true, size: 8 }), /in-memory store/);
});

test('ordinary in-memory downloads retain independent flush copies', async () => {
  const files = new Map();
  const target = await new SnapshotStore(null, files).downloadTarget('fixture');
  target.file.write(new Uint8Array([1]), { at: 0 });
  target.file.flush();
  const first = files.get('fixture.snap');
  target.file.write(new Uint8Array([2]), { at: 0 });
  assert.equal(first[0], 1);
  target.file.flush();
  assert.notEqual(files.get('fixture.snap').buffer, first.buffer);
  assert.equal(files.get('fixture.snap')[0], 2);
});
