import { createChunkFetch } from './asset-fetch.mjs?v=net5';
// Only immutable OS/app files listed in the index are reconstructed. The
// emulator, Android and Roblox all execute on the visitor's computer.
const originalFetch = globalThis.fetch.bind(globalThis);
const assets = createChunkFetch(new URL('../assets/asset-index.json', import.meta.url), { fetch: originalFetch, cacheBytes: 128 * 1024 * 1024 });
// Do not suspend worker-module evaluation: its message handler must be
// registered before the page sends the initial start message.
globalThis.fetch = (...args) => assets.then((fetchAssets) => fetchAssets(...args));
assets.catch(() => {}); // The requesting fetch still receives the failure.
