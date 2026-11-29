/* Developer use only: explicitly import this module from the emulator Worker
 * console. The app does not import or start it automatically.
 * Only WebGL object metadata and invalid uniform-block declaration bodies are
 * reported. Sampling stops after 64 draws, 15 seconds, or four invalid rows.
 * The first actual executor batch enables eight available standard texture
 * compression extensions once, and reports format counts before and after.
 * A one-shot executor wrapper forwards strings through the existing GL log;
 * its final report needs one subsequent executor batch to reach the page.
 */
export const ready = (async () => {
  const MARKER = 'ROBLOXONLINE_UBO_METADATA ';
  const MAX_DRAWS = 64, MAX_ROWS = 4, MAX_BLOCKS = 64;
  const CAPTURE_BLOCK_DECLARATIONS = true;
  const workerUrl = new URL(self.location.href);
  if (!workerUrl.pathname.endsWith('/app/worker.mjs')) throw new Error('Run in the emulator Worker.');
  const version = workerUrl.searchParams.get('v');
  if (!/^net[0-9]+$/.test(version ?? '')) throw new Error('Worker graphics module version is unavailable.');
  const moduleUrl = new URL('./gl.mjs?v=' + version, workerUrl).href;
  const { WebGlExecutor } = await import(moduleUrl);
  const executorProto = WebGlExecutor.prototype;

  function stopOld(value) {
    if (!value || typeof value !== 'object') return;
    const called = new Set();
    for (const key of ['stop', 'cleanup']) {
      const fn = value[key];
      if (typeof fn === 'function' && !called.has(fn)) {
        called.add(fn);
        try { Reflect.apply(fn, value, []); } catch { /* Never block replacement. */ }
      }
    }
  }
  function oldMetadata(value) {
    if (!value || !Array.isArray(value.rows) || !value.rows.length) return null;
    const numeric = ['draw', 'block', 'blockIndex', 'binding', 'required', 'requiredBytes', 'needed',
      'rangeSize', 'range', 'start', 'offset', 'totalBufferBytes', 'totalBufferSize', 'bufferSize',
      'bufferBytes', 'availableBytes'];
    const rows = value.rows.slice(0, MAX_ROWS).map(source => {
      const row = {};
      if (!source || typeof source !== 'object') return row;
      for (const key of numeric) if (Number.isFinite(source[key])) row[key] = source[key];
      for (const key of ['name', 'blockName']) {
        if (typeof source[key] === 'string' && /^[A-Za-z_]\w*(?:\[\d+\])?$/.test(source[key])) {
          row[key] = source[key].slice(0, 128);
        }
      }
      if (typeof source.bound === 'boolean') row.bound = source.bound;
      return row;
    });
    return { scope: 'previous-probe', rows };
  }

  const previous = self.__net7UboProbe;
  const previousMetadata = oldMetadata(previous);
  stopOld(self.__net7StorageProbe);
  delete self.__net7StorageProbe;
  stopOld(previous);
  delete self.__net7UboProbe;

  // Each bridge restores the exact method it found before forwarding the
  // original call unchanged. No executor instance or guest state is retained.
  let bridge = null;
  const pending = [];
  const enabledContexts = new WeakSet();
  function enableCompression(gl) {
    if (!gl || enabledContexts.has(gl)) return null;
    enabledContexts.add(gl);
    const names = ['WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc',
      'WEBGL_compressed_texture_etc1', 'WEBGL_compressed_texture_pvrtc',
      'WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb',
      'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'];
    const beforeCount = gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS)?.length ?? 0;
    const enabled = names.filter(name => !!gl.getExtension(name));
    const afterCount = gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS)?.length ?? 0;
    return { scope: 'compression-extensions-enabled', beforeCount, afterCount, enabled };
  }
  function publish(report) {
    pending.push(MARKER + JSON.stringify(report));
    if (bridge) return;
    const original = executorProto.execute;
    bridge = function (...args) {
      const own = bridge;
      if (executorProto.execute === own) executorProto.execute = original;
      bridge = null;
      const lines = pending.splice(0);
      try {
        const compression = enableCompression(this.gl);
        if (compression) lines.push(MARKER + JSON.stringify(compression));
      } catch { lines.push(MARKER + JSON.stringify({ scope: 'compression-extension-probe-error' })); }
      if (Array.isArray(this.log)) this.log.push(...lines);
      return Reflect.apply(original, this, args);
    };
    executorProto.execute = bridge;
  }

  const proto = WebGL2RenderingContext.prototype;
  const originalDraw = proto.drawElementsInstanced;
  const uploadFormatsAt = { compressedTexImage2D: 2, compressedTexSubImage2D: 6,
    compressedTexImage3D: 2, compressedTexSubImage3D: 8, texStorage2D: 2, texStorage3D: 2 };
  const uploadOriginals = {}, uploadWrappers = {}, uploadCounts = new Map();
  let timer;
  const seenPrograms = new WeakMap();
  const probe = self.__net7UboProbe = {
    active: true, stopped: null, drawSamples: 0, rows: [], probeErrors: 0, blocksSkipped: 0,
    textureFormats: [], textureFormatOverflow: 0,
    cleanup() { stop('manual'); },
  };
  function report(scope) {
    return { scope, active: probe.active, stopped: probe.stopped, drawSamples: probe.drawSamples,
      rows: probe.rows, probeErrors: probe.probeErrors, blocksSkipped: probe.blocksSkipped,
      textureFormats: probe.textureFormats, textureFormatOverflow: probe.textureFormatOverflow };
  }
  function stop(reason) {
    if (!probe.active) return;
    probe.active = false;
    probe.stopped = reason;
    clearTimeout(timer);
    if (proto.drawElementsInstanced === wrappedDraw) proto.drawElementsInstanced = originalDraw;
    for (const name of Object.keys(uploadWrappers)) {
      if (proto[name] === uploadWrappers[name]) proto[name] = uploadOriginals[name];
    }
    publish(report('current-probe-final'));
  }
  function declarationBodies(gl, program, blockName) {
    const base = blockName.replace(/\[\d+\]$/, '');
    if (!/^[A-Za-z_]\w*$/.test(base)) return [];
    const pattern = new RegExp('\\buniform\\s+' + base + '\\s*\\{', 'g');
    const rows = [];
    for (const shader of (gl.getAttachedShaders(program) || []).slice(0, 2)) {
      const type = gl.getShaderParameter(shader, gl.SHADER_TYPE);
      const stage = type === gl.VERTEX_SHADER ? 'vertex' : type === gl.FRAGMENT_SHADER ? 'fragment' : null;
      if (!stage || rows.some(row => row.stage === stage)) continue;
      const source = (gl.getShaderSource(shader) || '').replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, ' ');
      pattern.lastIndex = 0;
      const match = pattern.exec(source);
      if (!match) continue;
      let end = pattern.lastIndex, depth = 1;
      for (; end < source.length && depth; end++) {
        if (source[end] === '{') depth++;
        else if (source[end] === '}') depth--;
      }
      if (depth) continue;
      const body = source.slice(pattern.lastIndex, end - 1).replace(/\s+/g, ' ').trim();
      rows.push({ stage, body: body.slice(0, 384), truncated: body.length > 384 });
    }
    return rows;
  }
  function observe(gl) {
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    if (!program) return;
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORM_BLOCKS);
    if (!Number.isInteger(count) || count < 0) return;
    probe.blocksSkipped += Math.max(0, count - MAX_BLOCKS);
    let seen = seenPrograms.get(program);
    if (!seen) seenPrograms.set(program, seen = new Set());
    const sizes = new Map();
    for (let index = 0; index < Math.min(count, MAX_BLOCKS) && probe.rows.length < MAX_ROWS; index++) {
      const required = gl.getActiveUniformBlockParameter(program, index, gl.UNIFORM_BLOCK_DATA_SIZE);
      const binding = gl.getActiveUniformBlockParameter(program, index, gl.UNIFORM_BLOCK_BINDING);
      if (!Number.isFinite(required) || !Number.isInteger(binding) || binding < 0) continue;
      const buffer = gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, binding);
      const rangeSize = gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, binding);
      const start = gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, binding);
      let totalBufferBytes = 0;
      if (buffer) {
        if (sizes.has(buffer)) totalBufferBytes = sizes.get(buffer);
        else {
          const previousBinding = gl.getParameter(gl.UNIFORM_BUFFER_BINDING);
          try {
            gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
            totalBufferBytes = gl.getBufferParameter(gl.UNIFORM_BUFFER, gl.BUFFER_SIZE);
          } finally {
            gl.bindBuffer(gl.UNIFORM_BUFFER, previousBinding);
          }
          sizes.set(buffer, totalBufferBytes);
        }
      }
      if (![rangeSize, start, totalBufferBytes].every(Number.isFinite)) continue;
      // A zero indexed size may be bindBufferBase; its storage still counts.
      const availableBytes = !buffer ? 0 : rangeSize > 0
        ? Math.max(0, Math.min(rangeSize, totalBufferBytes - start)) : totalBufferBytes;
      if (required <= availableBytes) continue;
      const name = String(gl.getActiveUniformBlockName(program, index) || '').slice(0, 128);
      const key = [index, binding, required, rangeSize, start, totalBufferBytes].join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      const row = { draw: probe.drawSamples, blockIndex: index, name, required, binding,
        bound: !!buffer, rangeSize, start, totalBufferBytes, availableBytes };
      probe.rows.push(row);
      if (CAPTURE_BLOCK_DECLARATIONS) {
        try { row.declarations = declarationBodies(gl, program, name); }
        catch { probe.probeErrors++; }
      }
    }
  }
  function wrappedDraw(...args) {
    if (probe.active) {
      probe.drawSamples++;
      try { observe(this); } catch { probe.probeErrors++; }
      if (probe.rows.length >= MAX_ROWS) stop('4 invalid rows');
      else if (probe.drawSamples >= MAX_DRAWS) stop('64 draw samples');
    }
    return Reflect.apply(originalDraw, this, args);
  }
  for (const [name, formatAt] of Object.entries(uploadFormatsAt)) {
    const original = proto[name];
    if (typeof original !== 'function') continue;
    uploadOriginals[name] = original;
    const wrapped = uploadWrappers[name] = function (...args) {
      if (probe.active && Number.isFinite(args[0]) && Number.isFinite(args[formatAt])) {
        const key = [name, args[0], args[formatAt]].join(':');
        let row = uploadCounts.get(key);
        if (!row && uploadCounts.size < 16) {
          row = { method: name, target: args[0], format: args[formatAt], count: 0 };
          uploadCounts.set(key, row);
          probe.textureFormats.push(row);
        }
        if (row) row.count++;
        else probe.textureFormatOverflow++;
      }
      return Reflect.apply(original, this, args);
    };
    proto[name] = wrapped;
  }
  proto.drawElementsInstanced = wrappedDraw;
  timer = setTimeout(() => stop('15 seconds'), 15_000);
  if (previousMetadata) publish(previousMetadata);
  publish({ scope: 'current-probe-start', maxDrawSamples: MAX_DRAWS, maxRows: MAX_ROWS, maxMilliseconds: 15_000 });
  return 'Bounded UBO metadata probe installed; reports use ROBLOXONLINE_UBO_METADATA in vetroState.gpu.log.';
})()
