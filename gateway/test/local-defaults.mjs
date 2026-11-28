import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_UDP_CIDRS, localOptions } from '../start-local.mjs';
import { BLOCKED, udpPolicyFrom } from '../src/policy.mjs';
import { DEFAULT_LIMITS, Ledger, limitsFrom } from '../src/ledger.mjs';
import { configFrom } from '../src/gateway.mjs';
import { Lane } from '../src/lane.mjs';
import { decode, encode } from '../src/protocol.mjs';

const GAME_IP = '128.116.97.33';
const GAME_PORT = 63623;

test('local defaults admit observed Roblox STUN and game ports without widening address ranges', () => {
  const { host, port, vars } = localOptions({});
  assert.equal(host, '127.0.0.1');
  assert.equal(port, 8787);
  assert.equal(vars.UDP_ALLOW_CIDRS, DEFAULT_UDP_CIDRS.join(','));
  assert.equal(vars.UDP_ALLOW_PORTS, '3478,49152-65535');
  const policy = udpPolicyFrom(vars);
  assert.equal(policy.check(GAME_IP, 3478), null);
  assert.equal(policy.check(GAME_IP, GAME_PORT), null);
  assert.equal(policy.check(GAME_IP, 53), 'port');
  for (const ip of ['96.0.23.163', '32.185.95.100', '1.1.1.1']) {
    assert.equal(policy.check(ip, 3478), 'address');
  }
  for (const [ip] of BLOCKED) assert.equal(policy.check(ip, 3478), 'address');
  const limits = limitsFrom(vars);
  assert.equal(limits.conns, 64);
  assert.equal(DEFAULT_LIMITS.conns, 32);
  assert.equal(configFrom(vars).laneConns, 32);
  assert.equal(limits.udpRate, 1024);
  assert.equal(limits.udpBurst, 2048);
  assert.equal(limits.udpFlows, 16);
  assert.equal(limits.rate, 8 * 1024 * 1024);
  assert.equal(limits.burst, 16 * 1024 * 1024);
  assert.equal(limits.bytes, 2 * 1024 * 1024 * 1024);
});

test('local defaults preserve explicit connection, UDP and destination overrides', () => {
  const overrides = {
    UDP_ALLOW_CIDRS: `${GAME_IP}/32`, UDP_ALLOW_PORTS: '60000',
    LIMIT_UDP_RATE: '512', LIMIT_UDP_BURST: '768', LIMIT_UDP_FLOWS: '8',
    LIMIT_CONNS: '12',
    LIMIT_RATE: '1048576', LIMIT_BURST: '2097152', LIMIT_BYTES: '67108864',
  };
  const options = localOptions(overrides);
  for (const [key, value] of Object.entries(overrides)) assert.equal(options.vars[key], value, key);
  assert.equal(limitsFrom(options.vars).conns, 12);
  assert.equal(udpPolicyFrom(localOptions({ UDP_ALLOW_PORTS: '' }).vars).enabled, false);
  assert.equal(udpPolicyFrom(localOptions({ UDP_ALLOW_CIDRS: '' }).vars).enabled, false);
});

test('local TCP capacity is shared across lanes, bounded at 64, and released on close', async () => {
  const limits = limitsFrom(localOptions({}).vars);
  const ledger = new Ledger(limits, { now: () => 0 });
  const sockets = [], frames = [];
  const lanes = Array.from({ length: 3 }, (_, index) => {
    assert.deepEqual(ledger.openLane(index), { ok: true });
    const lane = new Lane({
      lane: index, ledger, limits, now: () => 0, tickMs: 0,
      send: (data) => { if (typeof data !== 'string') frames.push(decode(data)); },
      close: () => {}, resolver: async () => { throw new Error('not DNS'); }, log: () => {},
      connect: ({ hostname, port }) => {
        assert.equal(hostname, '93.184.215.14'); assert.equal(port, 443);
        let controller;
        const socket = {
          opened: Promise.resolve({}), closed: false,
          readable: new ReadableStream({ start: (c) => { controller = c; } }),
          writable: new WritableStream(),
          close() {
            if (this.closed) return;
            this.closed = true;
            controller.close();
          },
        };
        sockets.push(socket);
        return socket;
      },
    });
    lane.start();
    return lane;
  });
  const admit = (start, count) => Promise.all(Array.from({ length: count }, (_, offset) => {
    const n = start + offset;
    return lanes[n % 2].onMessage(encode.connect(n + 1, '93.184.215.14', 443));
  }));
  try {
    // These are simultaneous live transports, held open by owned fake
    // streams. No production connector or external endpoint is contacted.
    await admit(0, 40);
    assert.equal(ledger.counters().conns, 40);
    assert.equal(sockets.length, 40);
    await admit(40, 24);
    assert.equal(ledger.counters().conns, 64);
    assert.deepEqual(lanes.map((lane) => lane.conns.size), [32, 32, 0]);
    assert.equal(frames.filter((frame) => frame.type === 'connected').length, 64);
    assert(!sockets.some((socket) => socket.closed));
    // The third lane has room, so the refusal must be the shared session
    // cap and cannot be confused with the unchanged per-lane cap of 32.
    await lanes[2].onMessage(encode.connect(65, '93.184.215.14', 443));
    assert.deepEqual(frames.filter((frame) => frame.type === 'refused'), [{ type: 'refused', id: 65, reason: 'limit', fromGateway: true }]);
    assert.deepEqual(lanes[2].counters.tcpLimitCauses, { 'session-conns': 1 });
    assert.equal(sockets.length, 64, 'refused connection creates no socket');
    assert.equal(ledger.counters().conns, 64);
  } finally { for (const lane of lanes) lane.end('done'); }
  assert.equal(ledger.counters().conns, 0);
  assert.equal(ledger.counters().lanes, 0);
  assert(lanes.every((lane) => lane.conns.size === 0));
  assert(sockets.every((socket) => socket.closed));
});

test('local packet budget carries a bidirectional join burst larger than the former limit', async () => {
  const vars = localOptions({}).vars;
  const limits = limitsFrom(vars);
  const ledger = new Ledger(limits, { now: () => 0 });
  const payload = new Uint8Array(64).fill(7);
  let remoteReceive;
  let sockets = 0, outgoing = 0, incoming = 0;
  const events = [];
  const lane = new Lane({
    send: (data) => {
      if (typeof data === 'string') return;
      const frame = decode(data);
      if (frame.type === 'udpRecv') { incoming++; assert.deepEqual(frame.data, payload); }
    },
    close: () => {}, connect: () => { throw new Error('not TCP'); },
    connectUdp: ({ hostname, port, onMessage }) => {
      assert.equal(hostname, GAME_IP); assert.equal(port, GAME_PORT);
      sockets++; remoteReceive = onMessage;
      return { opened: Promise.resolve({}), send: async (data) => { outgoing++; assert.deepEqual(data, payload); }, close: () => {} };
    },
    udpPolicy: udpPolicyFrom(vars), ledger, limits, now: () => 0, tickMs: 0,
    onUdpDiagnostic: (event) => events.push(event),
    resolver: async () => { throw new Error('not DNS'); }, log: () => {},
  });
  lane.start();
  try {
    // Frozen time prevents token refill: all 1200 datagrams use one shared
    // session burst. Sequential delivery isolates packet budget from queues.
    for (let n = 0; n < 600; n++) {
      await lane.onMessage(encode.udpSend(1, GAME_IP, GAME_PORT, payload));
      const flow = lane.udpFlows.get(1);
      assert(flow && !flow.closed, `flow must survive outgoing datagram ${n}`);
      remoteReceive(payload);
      await flow.receives;
    }
    assert.equal(sockets, 1);
    assert.equal(outgoing, 600);
    assert.equal(incoming, 600);
    assert.equal(lane.counters.udpDropped, 0);
    assert.deepEqual(lane.counters.refused, {});
    assert.deepEqual(events, []);
    assert.equal(ledger.counters().udpFlows, 1);
  } finally { lane.end('done'); }
});
