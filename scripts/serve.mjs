import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveCachedFile } from './cache-range.mjs';
import { createBuildReceiver } from './prepare-receiver.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.BROWSER_ANDROID_PORT || 8080);
const assetRoot = process.env.BROWSER_ANDROID_ASSET_ROOT ? resolve(process.env.BROWSER_ANDROID_ASSET_ROOT) : null;
const devDiskRoot = process.env.BROWSER_ANDROID_DEV_DISK_ROOT ? resolve(process.env.BROWSER_ANDROID_DEV_DISK_ROOT) : null;
const buildReceiver = createBuildReceiver({
  token: process.env.BROWSER_ANDROID_BUILD_TOKEN || '',
  outputDirectory: process.env.BROWSER_ANDROID_BUILD_OUTPUT || join(root,'.local-build'),
  origin: `http://127.0.0.1:${port}`,
});
const types = { '.html':'text/html; charset=utf-8', '.mjs':'text/javascript', '.js':'text/javascript', '.css':'text/css', '.json':'application/json', '.wasm':'application/wasm', '.png':'image/png', '.svg':'image/svg+xml' };
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://local');
    if (await buildReceiver(request,response,url)) return;
    if (assetRoot && devDiskRoot && url.pathname.startsWith('/assets/aosp/') && url.pathname.endsWith('/super.img')) {
      await serveCachedFile(request,response,{directory:join(assetRoot,'cache/super.img'),size:1557220456});
      return;
    }
    if (assetRoot && url.pathname === '/assets/asset-index.json') {
      const index = JSON.parse(await readFile(join(assetRoot, 'runtime/asset-index.json'), 'utf8'));
      index.shards = index.shards.map((_, i) => `/__assets/${i}/`);
      response.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-cache'}).end(JSON.stringify(index));
      return;
    }
    let file = resolve(root, '.' + decodeURIComponent(url.pathname));
    if (file !== root && !file.startsWith(root + sep)) { response.writeHead(403).end(); return; }
    if (assetRoot && url.pathname.startsWith('/assets/aosp/')) {
      file = resolve(assetRoot, 'runtime', '.' + decodeURIComponent(url.pathname.slice('/assets'.length)));
      if (!file.startsWith(assetRoot + sep)) { response.writeHead(403).end(); return; }
    }
    if (devDiskRoot && url.pathname.startsWith('/assets/aosp/')) {
      if (url.pathname.endsWith('/userdata.img')) file=join(devDiskRoot,'userdata.img');
      if (url.pathname.endsWith('/web/disk-head.bin')) file=join(devDiskRoot,'disk-head.bin');
    }
    if (assetRoot && url.pathname.startsWith('/__assets/')) {
      file = resolve(assetRoot, 'shards', '.' + decodeURIComponent(url.pathname.slice('/__assets'.length)));
      if (!file.startsWith(assetRoot + sep)) { response.writeHead(403).end(); return; }
    }
    let info = await stat(file);
    if (info.isDirectory()) { file = join(file, 'index.html'); info = await stat(file); }
    let start = 0;
    let end = info.size - 1;
    let partial = false;
    if (request.headers.range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range);
      if (!match) { response.writeHead(416).end(); return; }
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), end) : end;
      partial = true;
      if (start > end || start >= info.size) { response.writeHead(416, {'Content-Range':`bytes */${info.size}`}).end(); return; }
    }
    const headers = { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Accept-Ranges':'bytes', 'Content-Length':String(end-start+1), 'Cache-Control':'no-cache' };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
    response.writeHead(partial ? 206 : 200, headers);
    if (request.method === 'HEAD') response.end();
    else createReadStream(file,{start,end}).on('error',()=>response.destroy()).pipe(response);
  } catch (error) {
    if(response.headersSent) response.destroy(error);
    else response.writeHead(error.code === 'ENOENT' ? 404 : 500).end('File unavailable');
  }
});
server.requestTimeout = 30 * 60 * 1000;
server.listen(port, '127.0.0.1', () => console.log(`RobloxOnline: http://127.0.0.1:${port}`));
