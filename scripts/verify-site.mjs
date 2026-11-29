import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = async (path) => JSON.parse(await readFile(join(root,path),'utf8'));
const build = await json('build-info.json');
assert.equal(build.androidBootVerified,true,'Android boot has not been verified');
assert.equal(build.roblox.preinstalledSnapshot,true,'The published image must already contain Roblox');
assert.equal(build.roblox.installationVerified,true,'Roblox installation has not been verified');
assert.equal(build.roblox.package, 'com.roblox.client');
const joinVerification = await json(build.network.gameJoinVerification);
assert.equal(joinVerification.gameJoinVerified, build.network.gameJoinVerified);
assert.equal(joinVerification.gameplayVerified, build.gameplayVerified);
assert.equal(build.roblox.sha256, '6674ca356ed366c3b30f03112c859422e22cb436c850a48a04b6598f35fad786');
const provenance = await json('assets/provenance/roblox-verification.json');
assert.equal(provenance.apksignerExit,0);
assert.equal(provenance.allSignersAuthorizedByRoblox,true);
assert.equal(provenance.sha256,build.roblox.sha256);
const wasm = await readFile(join(root,'wasm/vetro_wasm.wasm'));
assert(WebAssembly.validate(wasm), 'Invalid emulator WebAssembly');
assert.equal(createHash('sha256').update(wasm).digest('hex'),'e670d3077af3e33efc51f80e781d718096feee2f56c59301826f775e3949f197');
const networkWasm = await readFile(join(root,'wasm/vetro_wasm_udp.wasm'));
assert(WebAssembly.validate(networkWasm), 'Invalid UDP-enabled emulator WebAssembly');
assert.equal(createHash('sha256').update(networkWasm).digest('hex'),'d914bb97222688400c69b8efc1de69932e1b48cec9886ab717f11ac0d6d70883');
const compatibility = await json('assets/provenance/wasm-network-compatibility.json');
assert.equal(compatibility.wasmSha256,'d914bb97222688400c69b8efc1de69932e1b48cec9886ab717f11ac0d6d70883');
assert.equal(compatibility.publishedCoreStateEqual,true);
assert.equal(compatibility.networkResetAccepted,true);
const graphics = await json('runtime-patches/graphics-source-sha256.json');
const graphicsWasm = await readFile(join(root,graphics.wasmFile));
assert(WebAssembly.validate(graphicsWasm), 'Invalid graphics-enabled emulator WebAssembly');
assert.equal(createHash('sha256').update(graphicsWasm).digest('hex'),'57272ebdaf0d19e8e9d98dfe9175979c43e2883f424f9457a045ce823a50c8b3');
assert.equal(graphicsWasm.length,graphics.wasmSize);
assert.equal(graphics.verifiedPatchApplies,true);
assert.equal(graphics.graphicsTestsPassed,20);
const graphicsPatch = await readFile(join(root,'runtime-patches',graphics.patch));
assert.equal(createHash('sha256').update(graphicsPatch).digest('hex'),graphics.patchSha256);
const recovery = await json('runtime-patches/udp-recovery-source-sha256.json');
const recoveryWasm = await readFile(join(root,recovery.wasmFile));
assert(WebAssembly.validate(recoveryWasm), 'Invalid UDP recovery emulator WebAssembly');
assert.equal(createHash('sha256').update(recoveryWasm).digest('hex'),'dafcec975b7913c2b7a93c51328838849d8c5dc2b0c18eed841eadef4cdd18ea');
assert.equal(recovery.baseWasmSha256,graphics.wasmSha256);
assert.equal(recoveryWasm.length,recovery.wasmSize);
assert.equal(recovery.verifiedPatchApplies,true);
assert.equal(recovery.networkTestsPassed,66);
assert.equal(recovery.snapshotFormat,4);
assert.deepEqual(recovery.transientRefusalCodes,[1,4,7]);
assert.deepEqual(recovery.hardRefusalCodes,[2,3,5,6]);
const recoveryPatch = await readFile(join(root,'runtime-patches',recovery.patch));
assert.equal(createHash('sha256').update(recoveryPatch).digest('hex'),recovery.patchSha256);
const framebuffer = await json('runtime-patches/framebuffer-replay-source-sha256.json');
const currentWasm = await readFile(join(root,framebuffer.wasmFile));
assert(WebAssembly.validate(currentWasm), 'Invalid graphics replay emulator WebAssembly');
assert.equal(createHash('sha256').update(currentWasm).digest('hex'),'e0ed5e91307e7c648ba0f232854192099c189e909e946de31d9de3e6a017ca1e');
assert.equal(framebuffer.baseWasmSha256,recovery.wasmSha256);
assert.equal(currentWasm.length,framebuffer.wasmSize);
assert.equal(framebuffer.graphicsTestsPassed,23);
assert.equal(framebuffer.snapshotFormat,4);
assert.equal(framebuffer.serializedFieldsChanged,false);
assert.equal(framebuffer.framebufferZeroMappingChanged,false);
assert.equal(framebuffer.verifiedPatchApplies,true);
const framebufferPatch = await readFile(join(root,'runtime-patches',framebuffer.patch));
assert.equal(createHash('sha256').update(framebufferPatch).digest('hex'),framebuffer.patchSha256);
const blockBinding = await json('runtime-patches/uniform-block-binding-source-sha256.json');
const blockBindingWasm = await readFile(join(root,blockBinding.wasmFile));
assert(WebAssembly.validate(blockBindingWasm), 'Invalid uniform-block binding emulator WebAssembly');
assert.equal(createHash('sha256').update(blockBindingWasm).digest('hex'),'9aad553002b0c3208ff2fb194621728832cf90e732f877b26d868cf4668aaccc');
assert.equal(blockBinding.baseWasmSha256,framebuffer.wasmSha256);
assert.equal(blockBinding.wasmSha256,build.core.sha256);
assert.equal(blockBinding.wasmFile,build.core.file);
assert.equal(blockBindingWasm.length,build.core.size);
assert.equal(blockBindingWasm.length,blockBinding.wasmSize);
assert.equal(blockBinding.graphicsTestsPassed,26);
assert.equal(blockBinding.javascriptExecutorTestsPassed,4);
assert.equal(blockBinding.snapshotFormat,4);
assert.equal(blockBinding.serializedFieldsChanged,false);
assert.equal(blockBinding.appendedOp.code,121);
assert.equal(blockBinding.legacyUniformBlockBindingOpRetained,true);
assert.equal(blockBinding.compatibleHostExecutorRequired,true);
assert.equal(blockBinding.verifiedPatchApplies,true);
const blockBindingPatch = await readFile(join(root,'runtime-patches',blockBinding.patch));
assert.equal(createHash('sha256').update(blockBindingPatch).digest('hex'),blockBinding.patchSha256);
const index = await json('assets/asset-index.json');
assert.equal(index.format,'pages-chunk-assets');
assert.equal(index.version,1);
assert.equal(index.files['roblox/Roblox.apk'].sha256,build.roblox.sha256);
assert.equal(index.files['roblox/Roblox.apk'].size,build.roblox.size);
const hint = await json('app/android-prebuilt.json');
assert.equal(compatibility.snapshotSha256,hint.sha256);
assert.equal(compatibility.snapshotKey,hint.key);
const manifestPath = posix.normalize(posix.join('app',hint.manifest));
const mapPath = posix.join(posix.dirname(manifestPath),'web/disk.json');
const layout = await json(mapPath);
for (const file of layout.files) {
  const virtualPath = posix.normalize(posix.join(posix.dirname(mapPath),file.path)).replace(/^assets\//,'');
  assert(index.files[virtualPath],`Missing Android disk file: ${virtualPath}`);
  assert.equal(index.files[virtualPath].size,file.size,`Wrong Android disk size: ${virtualPath}`);
  assert.equal(index.files[virtualPath].sha256,file.sha256,`Wrong Android disk digest: ${virtualPath}`);
}
const snapshotPath = posix.join(posix.dirname(manifestPath),'snapshots',hint.key+'.snap').replace(/^assets\//,'');
assert.equal(index.files[snapshotPath].sha256,hint.sha256,'Snapshot hint does not match packaged state');
for (const [path,file] of Object.entries(index.files)) {
  assert.equal(file.chunks.length,Math.ceil(file.size/file.chunkSize),`Wrong chunk count: ${path}`);
  for (const id of file.chunks) {
    if (id === null) continue;
    const object=index.objects[id];
    assert(object,`Missing object: ${id}`);
    assert(Number.isInteger(object.shard) && index.shards[object.shard],`Unknown shard: ${id}`);
    assert(/^[a-f0-9]{64}$/.test(id),`Bad object digest: ${id}`);
    assert(!object.path.includes('..'),`Unsafe object path: ${id}`);
  }
}
for (const url of index.shards) assert(url.startsWith('https://kkyian.github.io/browser-android-assets-'),`Unexpected asset origin: ${url}`);
async function checkScripts(directory) {
  for (const name of await readdir(join(root,directory))) {
    const path=join(directory,name);
    const info=await stat(join(root,path));
    if(info.isDirectory()) await checkScripts(path);
    else if(name.endsWith('.mjs')) {
      const result=spawnSync(process.execPath,['--check',join(root,path)],{encoding:'utf8'});
      assert.equal(result.status,0,`${path}: ${result.stderr}`);
    }
  }
}
await checkScripts('app');
await checkScripts('node');
await checkScripts('scripts');
for(const path of ['site.mjs','scripts/serve.mjs']) {
  const result=spawnSync(process.execPath,['--check',join(root,path)],{encoding:'utf8'});
  assert.equal(result.status,0,`${path}: ${result.stderr}`);
}
console.log(`Verified emulator, signed Roblox metadata, and ${Object.keys(index.files).length} large files across ${index.shards.length} static asset sites.`);
