import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeShaderSource } from '../app/shader-compat.mjs';

test('removes the signed identity around an unsigned bitmask array index', () => {
  assert.equal(normalizeShaderSource('value = table[(index & 63u) * 1 + 0].xyz;'), 'value = table[(index & 63u)    ].xyz;');
  assert.equal(normalizeShaderSource('a[(x&0x3FU)*1+0]'), 'a[(x&0x3FU)]');
  assert.equal(normalizeShaderSource('a[(x&0u)*1+0]'), 'a[(x&0u)]');
});

test('handles separate identities inside nested indexing without rewriting the outer expression', () => {
  assert.equal(normalizeShaderSource('a[b[(x&63u)*1+0] + c[(y&7u)*1+0]]'), 'a[b[(x&63u)] + c[(y&7u)]]');
});

test('keeps comments, whitespace and line numbers while removing only the four identity tokens', () => {
  const source = 'a[ ( x /* mask */ & 63u )\n * /* one */ 1 + // zero\n 0 ]';
  const result = normalizeShaderSource(source);
  assert.equal(result, 'a[ ( x /* mask */ & 63u )\n  /* one */   // zero\n  ]');
  assert.equal(result.split('\n').length, source.split('\n').length);
});

test('does not rewrite comments or preprocessor directives, including continuations', () => {
  for (const source of [
    '// a[(x&63u)*1+0]\n',
    '/* a[(x&63u)*1+0] */',
    '#define INDEX a[(x&63u)*1+0]\n',
    '#define INDEX \\\n a[(x&63u)*1+0]\n',
    '// continued comment \\\n a[(x&63u)*1+0]\n',
    'a[(x&63u)\n#define ONE 1\n*1+0]',
    '#define VALUE /* comment\n a[(x&63u)*1+0] */\n',
  ]) assert.equal(normalizeShaderSource(source), source);
});

test('leaves signed, floating-point, nonidentity and wider expressions unchanged', () => {
  for (const source of [
    'a[(x&63)*1+0]', 'a[(x&63u)*2+0]', 'a[(x&63u)*1+1]',
    'a[(x&63u)*1.0+0]', 'a[(x&63u)*1+0.0]', 'a[(x&63u)*1u+0u]',
    'a[(x&63u)*01+0]', 'a[(x&63u)*1+00]', 'a[(x&63u)*1-0]',
    'a[(x&63u)*1+0+offset]', 'a[offset+(x&63u)*1+0]',
    'a[((x&63u)*1+0)]', 'a[(next()&63u)*1+0]',
    'a[(x.field&63u)*1+0]', 'a[(x|63u)*1+0]', 'a[(x&63.0u)*1+0]',
    'value=(x&63u)*1+0;',
  ]) assert.equal(normalizeShaderSource(source), source);
});

test('comment masking preserves offsets beside non-ASCII comments and CRLF', () => {
  const source = '/* 日本語 🐈 */ a[(x&63u)*1+0];\r\nb[(y&7u)*1+0]';
  assert.equal(normalizeShaderSource(source), '/* 日本語 🐈 */ a[(x&63u)];\r\nb[(y&7u)]');
});

test('line comments and directives also preserve subsequent code with lone CR line endings', () => {
  const source = '// a[(x&63u)*1+0]\r#define INDEX a[(x&63u)*1+0]\ra[(x&63u)*1+0]';
  assert.equal(normalizeShaderSource(source), '// a[(x&63u)*1+0]\r#define INDEX a[(x&63u)*1+0]\ra[(x&63u)]');
});

test('normalization is idempotent and leaves ordinary valid shaders unchanged', () => {
  const source = '#version 300 es\nvoid main(){ gl_Position=vec4(1.0); }';
  assert.equal(normalizeShaderSource(source), source);
  const once = normalizeShaderSource('a[(x&63u)*1+0]');
  assert.equal(normalizeShaderSource(once), once);
});
