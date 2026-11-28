import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const JSON_LIMIT = 1024 * 1024;
const SNAPSHOT_LIMIT = 2 * 1024 * 1024 * 1024;
const MAGIC = Buffer.from('VETROSNP');
const KEY = /^[a-f0-9]{32}$/i;
const ROUTES = new Map([
  ['/build/report', 'POST'], ['/build/status', 'GET'],
  ['/build/metadata', 'POST'], ['/build/snapshot', 'POST'],
]);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function reply(res, status, body, extra = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(body) + '\n');
}

function keyOf(value) {
  if (typeof value !== 'string' || !KEY.test(value)) throw new HttpError(400, 'key must be 32 hexadecimal characters');
  return value.toLowerCase();
}

function metadataOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'meta must be an object');
  if (!Number.isSafeInteger(value.size) || value.size <= 0 || value.size >= SNAPSHOT_LIMIT) {
    throw new HttpError(400, 'meta.size must be a positive integer below 2 GiB');
  }
  return value;
}

async function jsonBody(req) {
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > JSON_LIMIT) { req.resume(); throw new HttpError(413, 'JSON body exceeds 1 MiB'); }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'JSON request body could not be read');
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object required');
    return value;
  } catch { throw new HttpError(400, 'body must be a JSON object'); }
}

/** Build-only routes for a loopback HTTP server. No listener is created here. */
export function createBuildReceiver({ token, outputDirectory, origin = 'http://127.0.0.1:8080' } = {}) {
  if (typeof token !== 'string' || token.length === 0) return async () => false;
  if (typeof outputDirectory !== 'string' || !outputDirectory) throw new TypeError('outputDirectory is required');
  const secret = Buffer.from(token);
  const requestedRoot = resolve(outputDirectory);
  const ready = mkdir(requestedRoot, { recursive: true }).then(() => realpath(requestedRoot));
  const metadata = new Map();
  const active = new Set();
  let state = { phase: 'idle', status: 'waiting', receivedBytes: 0, updatedAt: new Date().toISOString() };

  function setState(update) { state = { ...state, ...update, updatedAt: new Date().toISOString() }; }
  async function atomicJson(root, filename, value) {
    const temporary = join(root, `.${filename}.${randomUUID()}.part`);
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value) + '\n'); }
    finally { await handle.close(); }
    try { await rename(temporary, join(root, filename)); }
    catch (error) { await unlink(temporary).catch(() => {}); throw error; }
  }
  async function persistStatus(root) { await atomicJson(root, 'build-status.json', state); }
  function authorize(req) {
    const supplied = req.headers['x-build-token'];
    const bytes = typeof supplied === 'string' ? Buffer.from(supplied) : Buffer.alloc(0);
    if (bytes.length !== secret.length || !timingSafeEqual(bytes, secret)) throw new HttpError(401, 'invalid build token');
    if (req.headers.origin !== origin) throw new HttpError(403, 'invalid build origin');
  }
  async function getMetadata(root, key) {
    if (metadata.has(key)) return metadata.get(key);
    let handle;
    try {
      handle = await open(join(root, `${key}.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > JSON_LIMIT) throw new Error('invalid metadata file');
      const meta = metadataOf(JSON.parse(await handle.readFile('utf8')));
      metadata.set(key, meta);
      return meta;
    } catch { throw new HttpError(409, 'snapshot metadata is missing or invalid'); }
    finally { await handle?.close(); }
  }

  async function receiveSnapshot(req, root, key, meta) {
    if (active.has(key)) throw new HttpError(409, 'an upload for this key is already active');
    const declared = req.headers['content-length'];
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) !== meta.size)) {
      throw new HttpError(422, 'Content-Length does not match meta.size');
    }
    active.add(key);
    const partial = join(root, `${key}.snap.part`);
    const final = join(root, `${key}.snap`);
    const hash = createHash('sha256');
    const prefix = Buffer.alloc(MAGIC.length);
    let prefixSize = 0;
    let bytes = 0;
    let input;
    const onError = error => input?.destroy(error);
    const onAborted = () => input?.destroy(new HttpError(400, 'snapshot request aborted'));
    try {
      await unlink(partial).catch(error => { if (error.code !== 'ENOENT') throw error; });
      setState({ phase: 'capturing', status: 'receiving snapshot', key, size: meta.size, receivedBytes: 0, sha256: null });
      await persistStatus(root);
      const verify = new Transform({
        transform(chunk, encoding, callback) {
          bytes += chunk.length;
          if (bytes > meta.size) return callback(new HttpError(422, 'snapshot exceeds meta.size'));
          if (prefixSize < MAGIC.length) {
            const take = Math.min(MAGIC.length - prefixSize, chunk.length);
            chunk.copy(prefix, prefixSize, 0, take);
            prefixSize += take;
            if (prefixSize === MAGIC.length && !prefix.equals(MAGIC)) return callback(new HttpError(422, 'invalid VETROSNP magic'));
          }
          hash.update(chunk);
          setState({ receivedBytes: bytes });
          callback(null, chunk);
        },
      });
      // A separate bounded source protects the request socket when validation
      // fails, allowing a real HTTP error response instead of a reset.
      input = new PassThrough({ highWaterMark: 64 * 1024 });
      req.once('error', onError);
      req.once('aborted', onAborted);
      req.pipe(input);
      await pipeline(input, verify, createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
      if (bytes !== meta.size) throw new HttpError(422, 'snapshot byte count does not match meta.size');
      if (prefixSize !== MAGIC.length || !prefix.equals(MAGIC)) throw new HttpError(422, 'invalid VETROSNP magic');
      const sha256 = hash.digest('hex');
      await rename(partial, final);
      setState({ phase: 'captured', status: 'snapshot captured', key, size: bytes, receivedBytes: bytes, sha256 });
      await persistStatus(root);
      return { phase: 'captured', key, size: bytes, receivedBytes: bytes, sha256 };
    } catch (error) {
      req.unpipe(input);
      req.resume();
      await unlink(partial).catch(() => {});
      setState({ phase: 'error', status: error instanceof HttpError ? error.message : 'snapshot write failed', key, receivedBytes: bytes });
      await persistStatus(root).catch(() => {});
      throw error;
    } finally {
      req.off('error', onError);
      req.off('aborted', onAborted);
      active.delete(key);
    }
  }

  return async function buildReceiver(req, res, suppliedUrl) {
    const url = suppliedUrl instanceof URL ? suppliedUrl : new URL(suppliedUrl ?? req.url, origin);
    if (!url.pathname.startsWith('/build/')) return false;
    const method = ROUTES.get(url.pathname);
    if (!method) { reply(res, 404, { error: 'unknown build route' }); return true; }
    if (req.method !== method) { req.resume(); reply(res, 405, { error: 'method not allowed' }, { Allow: method }); return true; }
    try {
      if (req.method === 'POST') authorize(req);
      const address = req.socket.remoteAddress;
      if (address && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) throw new HttpError(403, 'build receiver is loopback only');
      const root = await ready;
      if (url.pathname === '/build/status') { reply(res, 200, state); return true; }
      if (url.pathname === '/build/report') {
        const report = await jsonBody(req);
        if ((report.phase !== undefined && typeof report.phase !== 'string') || (report.status !== undefined && typeof report.status !== 'string') || (report.phase === undefined && report.status === undefined)) {
          throw new HttpError(400, 'report requires a string phase or status');
        }
        const update = {};
        if (report.phase !== undefined) update.phase = report.phase;
        if (report.status !== undefined) update.status = report.status;
        if (report.details !== undefined) update.details = report.details;
        if (typeof report.error === 'string') update.error = report.error;
        setState(update);
        await persistStatus(root);
        reply(res, 202, state);
      } else if (url.pathname === '/build/metadata') {
        const body = await jsonBody(req);
        const key = keyOf(body.key);
        const meta = metadataOf(body.meta);
        if (active.has(key)) throw new HttpError(409, 'an upload for this key is already active');
        await atomicJson(root, `${key}.json`, meta);
        metadata.set(key, meta);
        setState({ phase: 'metadata', status: 'metadata accepted', key, size: meta.size, receivedBytes: 0, sha256: null });
        await persistStatus(root);
        reply(res, 202, { key, size: meta.size });
      } else {
        if ([...url.searchParams.keys()].some(key => key !== 'key') || url.searchParams.getAll('key').length !== 1) throw new HttpError(400, 'one snapshot key is required');
        const key = keyOf(url.searchParams.get('key'));
        const meta = await getMetadata(root, key);
        reply(res, 201, await receiveSnapshot(req, root, key, meta));
      }
    } catch (error) {
      req.resume();
      reply(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : 'build artifact storage failed' });
    }
    return true;
  };
}
