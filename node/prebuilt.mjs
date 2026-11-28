// The prebuilt Android snapshot (ADR 0031). Uses no Node API: it runs in the
// app's Worker (OPFS) and in Node (tests, tools).
//
// A snapshot at the home screen, made once per (image version, vetro-wasm
// snapshot format and machine configuration) by tools/aosp/prebuilt-snapshot.mjs
// and published next to the image on R2:
//
//   <image>/snapshots/<key>.json   info: key, its parts, size, sha256, the
//                                  SHA-256 of every PREBUILT_CHUNK bytes, the
//                                  metadata the app keeps with a snapshot
//   <image>/snapshots/<key>.snap   the snapshot file, as the app stores it
//   <image>/snapshots/<key>.blocks.json  optional: the disk blocks a restored
//                                  guest reads first (prefetch list)
//
// `key` is `snapshotKey(androidKeyParts(...))`, the same key as the app's own
// snapshots in OPFS: the app computes it from the vetro-wasm it runs and looks
// for exactly that file, so an incompatible prebuilt snapshot cannot even be
// found (404 = cold boot). The download goes straight into the snapshot cache
// (SnapshotStore), chunk by chunk, each chunk verified before it is written;
// an interrupted download resumes with an HTTP Range from the last verified
// chunk. The metadata file is written last: only then does the cache see the
// snapshot.

import { androidKeyParts } from './android.mjs';
import { sha256Hex, snapshotKey } from './persist.mjs';

/** Bytes per verified chunk of a prebuilt snapshot (16 MiB). */
export const PREBUILT_CHUNK = 16 << 20;

/** Format of the info file. */
export const PREBUILT_FORMAT = 'vetro-prebuilt-snapshot';

/** Storage failures cannot be repaired by downloading the same bytes again. */
function snapshotStorageError(operation, cause) {
  return Object.assign(new Error(`Snapshot storage failed while ${operation}: ${cause?.message ?? String(cause)}`, { cause }), {
    name: 'SnapshotStorageError', storage: true, fatal: true,
  });
}

/** URL of the info file of snapshot `key` next to the image's manifest. */
export const prebuiltInfoUrl = (manifestUrl, key) => new URL(`snapshots/${key}.json`, manifestUrl).href;
/** URL of the snapshot bytes. */
export const prebuiltSnapUrl = (manifestUrl, key) => new URL(`snapshots/${key}.snap`, manifestUrl).href;
/** URL of the snapshot's prefetch list (web/node/disk.mjs, `prefetchBlocks`). */
export const prebuiltBlocksUrl = (manifestUrl, key) => new URL(`snapshots/${key}.blocks.json`, manifestUrl).href;

/**
 * Key of the Android snapshots of machine `m` (built, disks added): see
 * `androidKeyParts`. `layout` is the opened LayoutSource of the disk map.
 * Returns { key, parts }.
 */
export async function androidSnapshotKey(m, { machine, devices, manifest, images, params, layout }) {
  const parts = androidKeyParts({
    format: m.snapshotVersion,
    configHash: m.snapshotConfigHash,
    ramMiB: machine.ramMiB,
    width: machine.width,
    height: machine.height,
    devices,
    version: manifest.version,
    images: images.map((f) => f.sha256),
    params,
    disk: { sha256: layout.sha256, size: Math.floor(layout.size / 512) * 512 },
  });
  return { key: await snapshotKey(parts), parts };
}

/** Checks an info file against the key it was looked up with; returns the reason it is unusable, or null. */
export function prebuiltProblem(info, key) {
  if (!info || info.format !== PREBUILT_FORMAT || info.version !== 1) return 'not a prebuilt snapshot info file';
  if (info.key !== key) return `key ${info.key}, wanted ${key}`;
  if (!Number.isSafeInteger(info.size) || info.size <= 0) return 'bad size';
  if (info.chunk !== PREBUILT_CHUNK || !Array.isArray(info.chunks) || info.chunks.length !== Math.ceil(info.size / PREBUILT_CHUNK)) return 'bad chunk list';
  if (typeof info.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(info.sha256) || info.chunks.some((sum) => typeof sum !== 'string' || !/^[a-f0-9]{64}$/i.test(sum))) return 'bad SHA-256';
  if (!info.meta || typeof info.meta !== 'object') return 'no metadata';
  return null;
}

/**
 * Decide whether a packaged cache is the current published image. Manual
 * saves are preserved verbatim. Legacy packaged files are verified one
 * PREBUILT_CHUNK at a time before an optional metadata-only provenance stamp.
 */
export async function checkCachedPrebuilt(meta, info, { openReader, writeMeta = async () => true, digest = sha256Hex, onProgress = () => {} } = {}) {
  if (!meta) return { reuse: false, reason: 'no complete cached snapshot' };
  if (meta.prebuilt !== true) return { reuse: true, meta, manual: true };
  const problem = prebuiltProblem(info, info?.key);
  if (problem) throw Object.assign(new Error(`published snapshot metadata: ${problem}`), { prebuilt: true });
  if (meta.size !== info.size) return { reuse: false, reason: 'cached packaged snapshot size changed' };
  const expected = info.sha256.toLowerCase();
  const stamped = meta.prebuiltSha256 !== undefined;
  if (stamped && (typeof meta.prebuiltSha256 !== 'string' || meta.prebuiltSha256.toLowerCase() !== expected)) {
    return { reuse: false, reason: 'cached packaged snapshot digest changed' };
  }
  let reader;
  let verifiedChunks = 0;
  try {
    reader = await openReader();
    if (reader.size !== info.size) return { reuse: false, reason: 'cached packaged snapshot is incomplete' };
    if (stamped) return { reuse: true, meta, verifiedChunks: 0 };
    const buffer = new Uint8Array(PREBUILT_CHUNK);
    for (let offset = 0; offset < info.size; offset += PREBUILT_CHUNK) {
      const chunk = buffer.subarray(0, Math.min(PREBUILT_CHUNK, info.size - offset));
      reader.readAt(chunk, offset);
      if ((await digest(chunk)).toLowerCase() !== info.chunks[verifiedChunks].toLowerCase()) {
        return { reuse: false, reason: `cached packaged snapshot failed chunk ${verifiedChunks} verification`, verifiedChunks };
      }
      verifiedChunks++;
      onProgress({ loaded: offset + chunk.length, total: info.size, verified: verifiedChunks });
    }
    const stampedMeta = { ...meta, prebuiltSha256: expected };
    try {
      if (await writeMeta(stampedMeta, meta) === false) {
        return { reuse: false, changed: true, reason: 'cached snapshot changed while its metadata was being verified' };
      }
      return { reuse: true, meta: stampedMeta, verifiedChunks };
    } catch (error) {
      // The bytes passed every hash check. An optional stamp must never turn
      // that valid cache into a destructive refresh or unnecessary download.
      return { reuse: true, meta, verifiedChunks, stampError: String(error?.message ?? error) };
    }
  } catch (error) {
    return { reuse: false, unavailable: true, reason: `cached snapshot verification unavailable: ${error?.message ?? error}` };
  } finally {
    reader?.close();
  }
}

/**
 * The info file for `key` next to the manifest: { info } if there is a usable
 * one, { missing: reason } otherwise (404 included: no prebuilt snapshot for
 * this vetro-wasm and image).
 */
export async function findPrebuilt(manifestUrl, key, { fetch: f = (...a) => globalThis.fetch(...a) } = {}) {
  const url = prebuiltInfoUrl(manifestUrl, key);
  let res;
  try {
    res = await f(url, { cache: 'no-cache' });
  } catch (e) {
    return { missing: `${url}: ${e.message ?? e}` };
  }
  if (!res.ok) return { missing: res.status === 404 || res.status === 403 ? 'no prebuilt snapshot for this vetro-wasm and image' : `${url}: status ${res.status}` };
  let info;
  try {
    info = await res.json();
  } catch {
    return { missing: `${url}: not JSON` };
  }
  const problem = prebuiltProblem(info, key);
  return problem ? { missing: `${url}: ${problem}` } : { info, url };
}

/**
 * Downloads the prebuilt snapshot described by `info` from `url` into `file`
 * (FileSystemSyncAccessHandle interface), resuming after the chunks `resume`
 * says are already verified ({ sha256, verified }, or null). Each chunk is
 * checked against its SHA-256 before it is written; after each chunk
 * `saveResume({ sha256, verified })` records progress. Network errors are
 * retried (with a Range from the last verified chunk) up to `retries` times
 * in a row. `onProgress({ loaded, total, verified, resumedFrom })`.
 * Returns { bytes, ms, resumedFrom, retries }.
 */
export async function downloadPrebuilt(info, url, file, { resume = null, saveResume = async () => {}, onProgress = () => {}, fetch: f = (...a) => globalThis.fetch(...a), retries = 6, digest = sha256Hex } = {}) {
  const t0 = performance.now();
  const n = info.chunks.length;
  let verified = resume && resume.sha256 === info.sha256 ? Math.min(resume.verified | 0, n) : 0;
  if (!resume || resume.sha256 !== info.sha256) file.truncate(0);
  const resumedFrom = verified * PREBUILT_CHUNK;
  let got = 0;
  let failures = 0;
  let totalRetries = 0;
  const buf = new Uint8Array(PREBUILT_CHUNK);
  while (verified < n) {
    const start = verified * PREBUILT_CHUNK;
    let fill = 0;
    try {
      const res = await f(url, { headers: start ? { Range: `bytes=${start}-` } : {}, cache: 'no-store' });
      if (start && res.status !== 206) throw Object.assign(new Error(`${url}: no Range support (status ${res.status})`), { fatal: true });
      if (!start && res.status !== 200 && res.status !== 206) throw Object.assign(new Error(`${url}: status ${res.status}`), { fatal: res.status < 500 });
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let at = 0;
        while (at < value.length) {
          const want = Math.min(PREBUILT_CHUNK, info.size - verified * PREBUILT_CHUNK);
          const take = Math.min(want - fill, value.length - at);
          buf.set(value.subarray(at, at + take), fill);
          fill += take;
          at += take;
          got += take;
          if (fill === want) {
            const chunk = buf.subarray(0, want);
            const sum = await digest(chunk);
            if (sum !== info.chunks[verified]) {
              await reader.cancel().catch(() => {});
              throw Object.assign(new Error(`chunk ${verified}: sha256 ${sum}, expected ${info.chunks[verified]}`), { chunk: true });
            }
            let storageOperation = 'writing snapshot bytes';
            try {
              if (file.write(chunk, { at: verified * PREBUILT_CHUNK }) !== want) throw new Error('short write');
              storageOperation = 'flushing snapshot bytes';
              file.flush();
              storageOperation = 'saving resume metadata';
              await saveResume({ sha256: info.sha256, verified: verified + 1 });
            } catch (cause) {
              await reader.cancel().catch(() => {});
              throw snapshotStorageError(storageOperation, cause);
            }
            verified++;
            fill = 0;
            failures = 0;
            if (verified === n) {
              if (at < value.length) throw Object.assign(new Error(`${url}: longer than ${info.size} bytes`), { fatal: true });
              await reader.cancel().catch(() => {});
              break;
            }
          }
          onProgress({ loaded: verified * PREBUILT_CHUNK + fill, total: info.size, verified, resumedFrom });
        }
        if (verified === n) break;
      }
      if (verified < n) throw new Error(`${url}: connection closed after ${start + got} bytes`);
    } catch (e) {
      if (e.fatal) throw e;
      failures++;
      totalRetries++;
      // A damaged chunk twice in a row is not the network.
      if (failures > retries || (e.chunk && failures > 1)) throw e;
      await new Promise((ok) => setTimeout(ok, Math.min(8000, 250 << failures)));
    }
  }
  if (file.getSize() !== info.size) file.truncate(info.size);
  return { bytes: got, ms: performance.now() - t0, resumedFrom, retries: totalRetries };
}
