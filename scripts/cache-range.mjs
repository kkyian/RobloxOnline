// Local development only: expose already downloaded raw chunks as one HTTP
// Range-capable file while the final compressed asset index is being built.
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export async function serveCachedFile(req, res, { directory, size, chunkSize = 4 * 1024 * 1024 }) {
  const match = req.headers.range ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range) : null;
  if (req.headers.range && !match) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }
  const start = match ? Number(match[1]) : 0;
  const end = match && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start < 0 || start > end || start >= size || !Number.isSafeInteger(start)) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' };
  if (match) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(match ? 206 : 200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  async function* bytes() {
    for (let position = start; position <= end;) {
      const number = Math.floor(position / chunkSize);
      const offset = position - number * chunkSize;
      const length = Math.min(chunkSize - offset, end - position + 1);
      const handle = await open(join(directory, `${String(number).padStart(5, '0')}.bin`), 'r');
      try {
        const result = Buffer.alloc(length);
        let got = 0;
        while (got < length) {
          const { bytesRead } = await handle.read(result, got, length - got, offset + got);
          if (!bytesRead) throw new Error(`Raw cache chunk ${number} ended early`);
          got += bytesRead;
        }
        yield result;
      } finally { await handle.close(); }
      position += length;
    }
  }
  await pipeline(Readable.from(bytes()), res);
}
