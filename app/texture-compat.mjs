// WebGL2 omits GLES texture-swizzle state. The host's existing channel
// mapping already matches these identity values, so their calls are no-ops.
// Nonidentity mappings still require texture-sampling emulation.
export function isIdentityTextureSwizzle(pname, value) {
  switch (pname) {
    case 0x8E42: return value === 0x1903; // TEXTURE_SWIZZLE_R = RED
    case 0x8E43: return value === 0x1904; // TEXTURE_SWIZZLE_G = GREEN
    case 0x8E44: return value === 0x1905; // TEXTURE_SWIZZLE_B = BLUE
    case 0x8E45: return value === 0x1906; // TEXTURE_SWIZZLE_A = ALPHA
    default: return false;
  }
}
