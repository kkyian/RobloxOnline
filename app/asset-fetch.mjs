// Reconstruct large immutable files from small static Pages assets. This
// adapter runs in the emulator Worker; it needs no server or service worker.
async function fetchObject(url, object, upstream, inactivityMs) {
  if (!Number.isSafeInteger(object.size) || object.size <= 0) throw new Error('Wrong asset chunk size');
  const abort = new AbortController();
  let timer, reader, response, complete = false, stopped = false;
  let rejectStalled;
  const stalled = new Promise((_, reject) => { rejectStalled = reject; });
  const progress = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (stopped) return;
      stopped = true;
      const error = Object.assign(new Error(`Asset chunk inactive for ${inactivityMs} ms (${url})`), { name: 'TimeoutError' });
      rejectStalled(error);
      abort.abort(error);
    }, inactivityMs);
  };
  try {
    progress();
    response = await Promise.race([upstream(url, { cache: 'force-cache', signal: abort.signal }), stalled]);
    if (!response.ok) throw new Error(`Asset chunk: HTTP ${response.status} (${url})`);
    if (!response.body) throw new Error(`Asset chunk has no body (${url})`);
    // Observe compressed bytes too: gzip may buffer input before producing
    // output, and a healthy slow transfer must keep extending its deadline.
    const source = response.body.pipeThrough(new TransformStream({
      transform(bytes, controller) { if (bytes.length) progress(); controller.enqueue(bytes); },
    }));
    const stream = object.encoding === 'gzip' ? source.pipeThrough(new DecompressionStream('gzip')) : source;
    reader = stream.getReader();
    const bytes = new Uint8Array(object.size);
    let length = 0;
    for (;;) {
      const part = await Promise.race([reader.read(), stalled]);
      if (part.done) break;
      if (part.value.length) progress();
      if (length + part.value.length > bytes.length) throw new Error(`Wrong asset chunk size (${url})`);
      bytes.set(part.value, length);
      length += part.value.length;
    }
    if (length !== bytes.length) throw new Error(`Wrong asset chunk size (${url})`);
    complete = true;
    return bytes;
  } finally {
    stopped = true;
    clearTimeout(timer);
    if (!complete) {
      abort.abort();
      // Cleanup must not become another indefinite wait if a broken source
      // ignores cancellation. The semaphore/pending entry can still recover.
      if (reader) reader.cancel().catch(() => {});
      else if (response?.body && !response.body.locked) response.body.cancel().catch(() => {});
    } else reader.releaseLock();
  }
}

export async function createChunkFetch(indexUrl, { fetch: upstream = globalThis.fetch.bind(globalThis), cacheBytes = 32 * 1024 * 1024, inactivityMs = 30_000 } = {}) {
  if (!Number.isFinite(inactivityMs) || inactivityMs <= 0) throw new Error('Asset inactivity timeout must be positive');
  indexUrl = new URL(indexUrl, globalThis.location?.href ?? 'http://localhost/').href;
  const response = await upstream(indexUrl);
  if (!response.ok) throw new Error(`Asset index: HTTP ${response.status}`);
  const index = await response.json();
  if (index.format !== 'pages-chunk-assets' || index.version !== 1) throw new Error('Unsupported asset index');
  const files = new Map(Object.entries(index.files).map(([path, file]) => [new URL(path, indexUrl).href, file]));
  const cache = new Map();
  const pending = new Map();
  let cachedBytes = 0;
  let activeLoads = 0;
  const loadQueue = [];
  const acquire = () => new Promise(resolve => {
    if (activeLoads < 4) { activeLoads++; resolve(); }
    else loadQueue.push(resolve);
  });
  const release = () => {
    if (loadQueue.length) loadQueue.shift()();
    else activeLoads--;
  };
  async function objectBytes(id) {
    if (cache.has(id)) {
      const data = cache.get(id);
      cache.delete(id);
      cache.set(id, data);
      return data;
    }
    if (pending.has(id)) return pending.get(id);
    const task = (async () => {
      await acquire();
      try {
      const object = index.objects[id];
      if (!object) throw new Error(`Missing asset object ${id}`);
      const base = new URL(index.shards[object.shard], indexUrl);
      const url = new URL(object.path, base);
      const bytes = await fetchObject(url, object, upstream, inactivityMs);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const got = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
      if (got !== id) throw new Error(`Asset chunk failed SHA-256: ${id}`);
      if (bytes.length <= cacheBytes) {
        while (cachedBytes + bytes.length > cacheBytes && cache.size) {
          const oldest = cache.keys().next().value;
          cachedBytes -= cache.get(oldest).length;
          cache.delete(oldest);
        }
        cache.set(id, bytes);
        cachedBytes += bytes.length;
      }
      return bytes;
      } finally { release(); }
    })();
    pending.set(id, task);
    try { return await task; } finally { pending.delete(id); }
  }
  function parseRange(value, size) {
    if (!value) return [0, size - 1, false];
    const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
    if (!match || (!match[1] && !match[2])) return null;
    let start;
    let end;
    if (!match[1]) {
      const count = Number(match[2]);
      if (count <= 0) return null;
      start = Math.max(0, size - count);
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
    return [start, end, true];
  }
  return async function chunkFetch(input, init = {}) {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const url = new URL(rawUrl, globalThis.location?.href ?? indexUrl);
    url.hash = '';
    const file = files.get(url.href);
    if (!file) return upstream(input, init);
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return new Response(null, { status: 405 });
    const requestHeaders = new Headers(init.headers ?? (input instanceof Request ? input.headers : {}));
    const range = parseRange(requestHeaders.get('Range'), file.size);
    if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${file.size}` } });
    const [start, end, partial] = range;
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      ETag: `"${file.sha256}"`,
    });
    if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${file.size}`);
    let position = start;
    let cancelled = false;
    const prefetch = end - start + 1 > 16 * 1024 * 1024;
    const ahead = new Map();
    const lastChunk = Math.floor(end / file.chunkSize);
    const stream = method === 'HEAD' ? null : new ReadableStream({
      async pull(controller) {
        try {
          if (cancelled) return;
          if (position > end) { controller.close(); return; }
          const number = Math.floor(position / file.chunkSize);
          const offset = position - number * file.chunkSize;
          const length = Math.min(file.chunkSize - offset, end - position + 1);
          const id = file.chunks[number];
          if (prefetch) {
            for (let next = number; next <= Math.min(lastChunk, number + 3); next++) {
              if (!ahead.has(next) && file.chunks[next] !== null) {
                const promise = objectBytes(file.chunks[next]);
                // Preserve the rejected promise for its eventual read while
                // preventing an unhandled rejection before that read occurs.
                promise.catch(() => {});
                ahead.set(next, promise);
              }
            }
          }
          const bytes = id === null ? new Uint8Array(length) : (await (ahead.get(number) ?? objectBytes(id))).subarray(offset, offset + length);
          ahead.delete(number);
          if (cancelled) return;
          if (bytes.length !== length) throw new Error('Asset chunk does not cover requested range');
          position += length;
          controller.enqueue(bytes);
        } catch (error) { if (!cancelled) controller.error(error); }
      },
      cancel() { cancelled = true; ahead.clear(); },
    });
    return new Response(stream, { status: partial ? 206 : 200, headers });
  };
}

export async function installChunkFetch(indexUrl, options) {
  globalThis.fetch = await createChunkFetch(indexUrl, options);
}
