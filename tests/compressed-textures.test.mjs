import test from 'node:test';
import assert from 'node:assert/strict';
import { WebGlExecutor } from '../app/gl.mjs';
import * as O from '../app/gl-ops.mjs';

const compressionExtensions = [
  'WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb',
  'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1',
  'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_pvrtc',
  'EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc',
];

function fixture(supported = new Map()) {
  const events = [], enabledFormats = new Set(), uploads = [];
  const create = name => () => { events.push(['create', name]); return {}; };
  const requireFormat = format => { assert(enabledFormats.has(format), 'compressed format must be enabled before allocation/upload'); };
  const gl = {
    VERTEX_SHADER: 0x8B31, FRAGMENT_SHADER: 0x8B30,
    getExtension(name) {
      events.push(['extension', name]);
      const formats = supported.get(name);
      if (!formats) return null;
      formats.forEach(format => enabledFormats.add(format));
      return {};
    },
    createBuffer: create('buffer'), createFramebuffer: create('framebuffer'),
    createShader: create('shader'), createProgram: create('program'),
    createVertexArray: create('vertexArray'), createSampler: create('sampler'),
    shaderSource() {}, compileShader() {}, attachShader() {}, linkProgram() {},
    getUniformLocation: () => ({}), samplerParameteri() {},
    texStorage2D(...args) { requireFormat(args[2]); uploads.push(['storage', ...args]); },
    compressedTexSubImage2D(...args) { requireFormat(args[6]); uploads.push(['subimage', ...args]); },
  };
  const executor = new WebGlExecutor({ getContext: () => gl }, () => {});
  const op = (code, args, blob = new Uint8Array()) => executor.execute(Uint32Array.of(code << 16 | args.length + 1, ...args), blob, new Uint8Array());
  return { executor, events, uploads, op };
}

test('all standard compression families are requested before the first host resource allocation', () => {
  const f = fixture();
  const firstResource = f.events.findIndex(([kind]) => kind === 'create');
  const requested = f.events.slice(0, firstResource).filter(([kind]) => kind === 'extension').map(([, name]) => name);
  for (const name of compressionExtensions) assert.equal(requested.filter(value => value === name).length, 1, name);
  assert.equal(f.executor.stats.errors, 0);
});

test('unavailable families return null without preventing the other requests or executor startup', () => {
  const f = fixture(new Map([['EXT_texture_compression_rgtc', [0x8DBB]]]));
  assert(f.events.some(([kind, name]) => kind === 'extension' && name === 'EXT_texture_compression_rgtc'));
  assert(f.events.some(([kind]) => kind === 'create'));
  assert.equal(f.executor.stats.errors, 0);
});

test('enabled S3TC and GLES3 ETC2 formats reach allocation and upload with unchanged enums and bytes', () => {
  for (const [extension, format] of [['WEBGL_compressed_texture_s3tc', 0x83F0], ['WEBGL_compressed_texture_etc', 0x9274]]) {
    const f = fixture(new Map([[extension, [format]]]));
    const block = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    f.op(O.TexStorage2D, [0x0DE1, 1, format, 4, 4]);
    f.op(O.CompressedTexSubImage2D, [0x0DE1, 0, 0, 0, 4, 4, format, 0, block.length], block);
    assert.deepEqual(f.uploads[0], ['storage', 0x0DE1, 1, format, 4, 4]);
    assert.deepEqual(f.uploads[1], ['subimage', 0x0DE1, 0, 0, 0, 4, 4, format, block]);
    assert.equal(f.executor.stats.errors, 0);
  }
});
