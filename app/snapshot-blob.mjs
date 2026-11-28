// Coalesce Machine.snapshotSaveTo's ephemeral views into fixed 8 MiB host
// buffers. The header arrives last at zero, which flushes the final body
// buffer before starting a separate header buffer. No per-callback slice
// or retained object is created for the writer's many tiny callbacks.
const BUFFER_BYTES = 8 * 1024 ** 2;

export function snapshotToBlob(machine, { maxBytes = 2 * 1024 ** 3 - 1, maxParts = 1_048_576 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Invalid snapshot byte limit');
  if (!Number.isSafeInteger(maxParts) || maxParts <= 0) throw new Error('Invalid snapshot piece limit');
  const pieces = [];
  let buffer = null;
  let bufferAt = 0;
  let used = 0;
  let copied = 0;

  function flush() {
    if (!buffer || !used) return;
    if (pieces.length >= maxParts) throw new Error('Direct snapshot exceeds the piece limit');
    // Keep only the used range in the Blob's part list, including the last
    // partial buffer. The backing allocation is never copied on flush.
    pieces.push({ at: bufferAt, bytes: buffer.subarray(0, used) });
    buffer = null;
    used = 0;
  }

  const size = machine.snapshotSaveTo((bytes, at) => {
    if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(at + bytes.byteLength)) throw new Error('Invalid snapshot piece');
    if (!bytes.byteLength) return;
    if (at + bytes.byteLength > maxBytes || copied + bytes.byteLength > maxBytes) throw new Error('Direct snapshot exceeds the in-memory byte limit');
    if (buffer && at !== bufferAt + used) flush();
    let consumed = 0;
    while (consumed < bytes.byteLength) {
      if (!buffer) {
        buffer = new Uint8Array(BUFFER_BYTES);
        bufferAt = at + consumed;
        used = 0;
      }
      const take = Math.min(BUFFER_BYTES - used, bytes.byteLength - consumed);
      // The common tiny-write path creates no temporary typed-array view.
      if (consumed === 0 && take === bytes.byteLength) buffer.set(bytes, used);
      else buffer.set(bytes.subarray(consumed, consumed + take), used);
      used += take;
      consumed += take;
      if (used === BUFFER_BYTES) flush();
    }
    copied += bytes.byteLength;
  });
  flush();
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) throw new Error('Invalid snapshot length');
  pieces.sort((a, b) => a.at - b.at);
  let expected = 0;
  for (const piece of pieces) {
    if (piece.at !== expected) throw new Error(`Snapshot gap or overlap at ${expected}`);
    expected += piece.bytes.byteLength;
  }
  if (expected !== size || copied !== size) throw new Error(`Snapshot reported ${size} bytes but produced ${expected}`);
  const blob = new Blob(pieces.map((piece) => piece.bytes), { type: 'application/octet-stream' });
  if (blob.size !== size) throw new Error('Snapshot Blob length differs');
  return { blob, size, parts: pieces.length };
}
