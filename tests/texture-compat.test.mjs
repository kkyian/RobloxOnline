import test from 'node:test';
import assert from 'node:assert/strict';
import { isIdentityTextureSwizzle } from '../app/texture-compat.mjs';

test('the four observed GLES identity swizzles are safe host no-ops', () => {
  for (const [pname, value] of [[36418, 6403], [36419, 6404], [36420, 6405], [36421, 6406]]) {
    assert.equal(isIdentityTextureSwizzle(pname, value), true);
  }
});

test('channel remapping and constant swizzles remain unsupported calls', () => {
  // Replicating red into every channel must preserve G/B/A calls for the
  // normal executor; dropping them would silently claim swizzle support.
  assert.deepEqual([0x8E42, 0x8E43, 0x8E44, 0x8E45].map((pname) => isIdentityTextureSwizzle(pname, 0x1903)), [true, false, false, false]);
  for (const pname of [0x8E42, 0x8E43, 0x8E44, 0x8E45]) {
    assert.equal(isIdentityTextureSwizzle(pname, 0), false); // ZERO
    assert.equal(isIdentityTextureSwizzle(pname, 1), false); // ONE
  }
  assert.equal(isIdentityTextureSwizzle(0x8E42, 0x1906), false); // alpha into red
});

test('filtering, wrapping, comparison and extension parameters stay on the normal path', () => {
  for (const [pname, value] of [
    [0x2801, 0x2601], // TEXTURE_MIN_FILTER = LINEAR
    [0x2800, 0x2600], // TEXTURE_MAG_FILTER = NEAREST
    [0x2802, 0x812F], // TEXTURE_WRAP_S = CLAMP_TO_EDGE
    [0x2803, 0x2901], // TEXTURE_WRAP_T = REPEAT
    [0x884C, 0x884E], // TEXTURE_COMPARE_MODE = COMPARE_REF_TO_TEXTURE
    [0x84FE, 1],      // TEXTURE_MAX_ANISOTROPY_EXT
    [0x8A48, 0x8A49], // TEXTURE_SRGB_DECODE_EXT = DECODE_EXT
    [0x8E46, 0x1903], // neighboring enum is not a scalar identity swizzle
  ]) assert.equal(isIdentityTextureSwizzle(pname, value), false);
});

test('only exact numeric enum pairs qualify', () => {
  for (const value of [undefined, null, NaN, Infinity, '6403', 6403.5, [6403]]) {
    assert.equal(isIdentityTextureSwizzle(0x8E42, value), false);
  }
  for (const pname of [undefined, null, NaN, Infinity, '36418', 36418.5]) {
    assert.equal(isIdentityTextureSwizzle(pname, 0x1903), false);
  }
});
