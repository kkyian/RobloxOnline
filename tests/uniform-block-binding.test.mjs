import test from 'node:test';
import assert from 'node:assert/strict';
import { WebGlExecutor } from '../app/gl.mjs';
import * as O from '../app/gl-ops.mjs';

function fixture() {
  const bindings = [], lookups = [];
  const indices = new Map([['Globals', 2], ['Instances', 1], ['Lighting', 0]]);
  let nextProgram = 0;
  const gl = {
    VERTEX_SHADER: 0x8B31, FRAGMENT_SHADER: 0x8B30, LINK_STATUS: 0x8B82,
    getExtension() {}, createBuffer: () => ({}), createFramebuffer: () => ({}),
    createShader: () => ({}), shaderSource() {}, compileShader() {},
    createProgram: () => ({ id: ++nextProgram }), attachShader() {}, linkProgram() {},
    getUniformLocation: () => ({}), createVertexArray: () => ({}),
    createSampler: () => ({}), samplerParameteri() {}, getProgramParameter: () => true,
    getUniformBlockIndex(program, name) { lookups.push([program.id, name]); return indices.get(name) ?? 0xffffffff; },
    uniformBlockBinding(program, index, binding) { bindings.push([program.id, index, binding]); },
  };
  const executor = new WebGlExecutor({ getContext: () => gl }, () => {});
  const op = (code, args, blob = new Uint8Array()) => executor.execute(Uint32Array.of(code << 16 | args.length + 1, ...args), blob, new Uint8Array());
  op(O.Create, [5, 17, 0]); // Program 1 belongs to the executor's presentation blit.
  const program = executor.objs[17];
  const named = (name, binding) => {
    const blob = new TextEncoder().encode(name);
    op(O.UniformBlockBindingName, [17, binding, 0, blob.length], blob);
  };
  return { executor, op, named, indices, bindings, lookups, program };
}

test('named bindings use arbitrary host block order instead of guest declaration indices', () => {
  const f = fixture();
  f.named('Lighting', 7);
  f.named('Globals', 3);
  assert.deepEqual(f.lookups, [[f.program.id, 'Lighting'], [f.program.id, 'Globals']]);
  assert.deepEqual(f.bindings, [[f.program.id, 0, 7], [f.program.id, 2, 3]]);
});

test('block lookups are cached within a link and refreshed after relinking', () => {
  const f = fixture();
  f.named('Lighting', 7);
  f.op(O.ProgramUniforms, [17, 0, 0]); // Uniform metadata must retain the block cache.
  f.named('Lighting', 8);
  assert.equal(f.lookups.length, 1);
  f.indices.set('Lighting', 1);
  f.op(O.LinkProgram, [17]);
  f.named('Lighting', 9);
  assert.equal(f.lookups.length, 2);
  assert.deepEqual(f.bindings, [[f.program.id, 0, 7], [f.program.id, 0, 8], [f.program.id, 1, 9]]);
});

test('declarations optimized out by the host never become invalid numeric bindings', () => {
  const f = fixture();
  f.named('Unused', 5);
  f.named('Unused', 6);
  assert.deepEqual(f.lookups, [[f.program.id, 'Unused']]);
  assert.deepEqual(f.bindings, []);
  assert.equal(f.executor.stats.errors, 0);
});

test('the existing numeric opcode remains compatible with older cores', () => {
  assert.equal(O.UniformBlockBinding, 88);
  const f = fixture();
  f.op(O.UniformBlockBinding, [17, 2, 4]);
  assert.deepEqual(f.bindings, [[f.program.id, 2, 4]]);
  assert.deepEqual(f.lookups, []);
});
