import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_UDP_CIDRS, localOptions } from '../start-local.mjs';
import { BLOCKED, udpPolicyFrom } from '../src/policy.mjs';
import { Ledger, limitsFrom } from '../src/ledger.mjs';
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
  assert.equal(limits.udpRate, 1024);
  assert.equal(limits.udpBurst, 2048);
  assert.equal(limits.udpFlows, 16);
  assert.equal(limits.rate, 8 * 1024 * 1024);
  assert.equal(limits.burst, 16 * 1024 * 1024);
  assert.equal(limits.bytes, 2 * 1024 * 1024 * 1024);
});

test('local defaults preserve explicit UDP limits and destination overrides', () => {
  const overrides = {
    UDP_ALLOW_CIDRS: `${GAME_IP}/32`, UDP_ALLOW_PORTS: '60000',
    LIMIT_UDP_RATE: '512', LIMIT_UDP_BURST: '768', LIMIT_UDP_FLOWS: '8',
    LIMIT_RATE: '1048576', LIMIT_BURST: '2097152', LIMIT_BYTES: '67108864',
  };
  const options = localOptions(overrides);
  for (const [key, value] of Object.entries(overrides)) assert.equal(options.vars[key], value, key);
  assert.equal(udpPolicyFrom(localOptions({ UDP_ALLOW_PORTS: '' }).vars).enabled, false);
  assert.equal(udpPolicyFrom(localOptions({ UDP_ALLOW_CIDRS: '' }).vars).enabled, false);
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
