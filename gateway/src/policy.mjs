// Destination policy of the network gateway: TCP80/443, and optional UDP
// with explicit address and port allowlists. Only public IPv4 unicast
// addresses, checked immediately before connection after any resolution.

export const ALLOWED_PORTS = Object.freeze([80, 443]);

/** Rejected IPv4 ranges: [first octets, prefix length, why]. */
export const BLOCKED = Object.freeze([
  ['0.0.0.0', 8, 'this network'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'shared address space (CGNAT, some cloud metadata)'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local (cloud metadata 169.254.169.254)'],
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'IETF protocol assignments'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, '6to4 relay anycast'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'benchmarking (the sinkhole\'s fake addresses)'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved and broadcast'],
]);

/** Dotted IPv4 to u32, or null if it is not exactly four decimal octets. */
export function parseIPv4(s) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  let v = 0;
  for (let i = 1; i <= 4; i++) {
    // No leading zeros: "010" is octal for some parsers.
    if (m[i].length > 1 && m[i][0] === '0') return null;
    const o = Number(m[i]);
    if (o > 255) return null;
    v = v * 256 + o;
  }
  return v;
}

const RANGES = BLOCKED.map(([base, len, why]) => {
  const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
  return { net: (parseIPv4(base) & mask) >>> 0, mask, why };
});

/** Why the address is not allowed, or null if it is a public unicast address. */
export function addressBlocked(ip) {
  const v = parseIPv4(ip);
  if (v === null) return 'not an IPv4 address';
  for (const r of RANGES) if (((v & r.mask) >>> 0) === r.net) return r.why;
  return null;
}

export const portAllowed = (port) => ALLOWED_PORTS.includes(port);

/** The REFUSED reason for a destination, or null if it may be connected to. */
export function checkDestination(ip, port) {
  if (!portAllowed(port)) return 'port';
  if (addressBlocked(ip) !== null) return 'address';
  return null;
}

/**
 * An explicit UDP destination allowlist. Empty lists keep UDP disabled.
 * Entries are public IPv4 addresses/CIDRs and decimal ports or port ranges;
 * addressBlocked is always checked first, even for a broad configured CIDR.
 */
export function udpPolicyFrom(vars = {}) {
  const entries = (value) => String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const cidrs = entries(vars.UDP_ALLOW_CIDRS);
  const ports = entries(vars.UDP_ALLOW_PORTS);
  if (cidrs.length > 256 || ports.length > 256) throw new Error('UDP allowlist exceeds 256 entries');
  const ranges = cidrs.map((value) => {
    const parts = value.split('/');
    const ip = parseIPv4(parts[0]);
    const bits = parts.length === 1 ? 32 : /^(0|[1-9][0-9]?)$/.test(parts[1]) ? Number(parts[1]) : -1;
    if (parts.length > 2 || ip === null || bits < 0 || bits > 32) throw new Error('Invalid UDP_ALLOW_CIDRS entry');
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((ip & mask) >>> 0) !== ip) throw new Error('UDP_ALLOW_CIDRS must use canonical network addresses');
    return { net: ip, mask };
  });
  const portRanges = ports.map((value) => {
    const match = /^([1-9][0-9]{0,4})(?:-([1-9][0-9]{0,4}))?$/.exec(value);
    const first = match ? Number(match[1]) : 0;
    const last = match ? Number(match[2] ?? match[1]) : 0;
    if (first < 1 || last > 65535 || first > last) throw new Error('Invalid UDP_ALLOW_PORTS entry');
    return { first, last };
  });
  const enabled = ranges.length > 0 && portRanges.length > 0;
  return {
    enabled,
    check(ip, port) {
      const blocked = addressBlocked(ip);
      if (blocked !== null) return 'address';
      const address = parseIPv4(ip);
      if (!ranges.some(({ net, mask }) => ((address & mask) >>> 0) === net)) return 'address';
      if (!Number.isInteger(port) || !portRanges.some(({ first, last }) => port >= first && port <= last)) return 'port';
      return enabled ? null : 'platform';
    },
  };
}
