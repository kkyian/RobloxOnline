import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, HEADER, MAX_UDP, OP } from '../src/protocol.mjs';
import { BLOCKED, udpPolicyFrom } from '../src/policy.mjs';
import { DEFAULT_LIMITS, Ledger, limitsFrom } from '../src/ledger.mjs';
import { GRANT, Lane, UDP_FLOW_QUEUE_MAX, UDP_QUEUE_MAX } from '../src/lane.mjs';

const IP = '93.184.215.14';
const PORT = 50000;
const policy = (extra = {}) => udpPolicyFrom({ UDP_ALLOW_CIDRS: `${IP}/32,93.184.215.15/32`, UDP_ALLOW_PORTS: `${PORT},51000-51010`, ...extra });
const settle = () => new Promise((ok) => setTimeout(ok, 0));
async function until(fn) {
  const end = Date.now() + 2000;
  while (!fn()) { if (Date.now() > end) throw new Error('UDP test timed out'); await settle(); }
}

function setup({ ledger = new Ledger(), now = Date.now, udp = true, blockedOpen = false, ...options } = {}) {
  const sent = [];
  const sockets = [];
  const l = new Lane({
    send: (data) => sent.push(data), close: () => {}, connect: () => { throw new Error('not TCP'); },
    resolver: async () => { throw new Error('not DNS'); }, ledger, now, tickMs: 0, log: () => {},
    limits: ledger.limits,
    udpPolicy: policy(),
    connectUdp: !udp ? null : ({ hostname, port, onMessage, onError }) => {
      let rejectOpen;
      const socket = {
        hostname, port, closed: false, written: [],
        opened: blockedOpen ? new Promise((ok, no) => { rejectOpen = no; }) : Promise.resolve({}),
        async send(data) { this.written.push(data.slice()); },
        close() { this.closed = true; rejectOpen?.(new Error('closed')); },
        receive: onMessage, fail: onError,
      };
      socket.opened.catch(() => {});
      sockets.push(socket);
      return socket;
    },
    ...options,
  });
  l.start();
  const frames = () => sent.filter((data) => typeof data !== 'string').map(decode);
  const hello = JSON.parse(sent[0]);
  return { l, sockets, ledger, frames, hello, msg: (frame) => l.onMessage(frame) };
}

test('UDP wire frames preserve datagrams and reject malformed payloads', () => {
  const payload = Uint8Array.of(0, 255, 42);
  const send = encode.udpSend(7, '1.2.3.4', 50000, payload);
  assert.equal(Buffer.from(send).toString('hex'), '080000000701020304c35000ff2a');
  assert.deepEqual(decode(send), { type: 'udpSend', id: 7, fromGateway: false, ip: '1.2.3.4', port: 50000, data: payload });
  assert.deepEqual(decode(encode.udpRecv(7, payload)), { type: 'udpRecv', id: 7, fromGateway: true, data: payload });
  assert.equal(decode(encode.udpRefused(7, 'platform')).reason, 'platform');
  assert.equal(decode(encode.udpClose(7)).type, 'udpClose');
  for (const frame of [
    encode.udpSend(1, IP, PORT, new Uint8Array()),
    encode.udpSend(1, IP, 0, payload),
    encode.udpSend(1, IP, PORT, new Uint8Array(MAX_UDP + 1)),
    encode.udpRecv(1, new Uint8Array()),
    encode.udpRecv(1, new Uint8Array(MAX_UDP + 1)),
    Uint8Array.of(OP.UDP_CLOSE, 0, 0, 0, 1, 0),
    Uint8Array.of(OP.UDP_REFUSED, 0, 0, 0, 1, 8),
  ]) assert.equal(decode(frame), null);
  assert.equal(decode(encode.udpSend(1, IP, PORT, new Uint8Array(MAX_UDP))).data.length, MAX_UDP);
});

test('UDP needs explicit IP and port lists; reserved addresses remain blocked', () => {
  assert.equal(udpPolicyFrom().enabled, false);
  assert.equal(policy({ UDP_ALLOW_PORTS: '' }).enabled, false);
  assert.equal(policy().check(IP, PORT), null);
  assert.equal(policy().check(IP, 51005), null);
  assert.equal(policy().check(IP, 22), 'port');
  assert.equal(policy().check('93.184.215.16', PORT), 'address');
  const broad = policy({ UDP_ALLOW_CIDRS: '0.0.0.0/0' });
  for (const [base] of BLOCKED) assert.equal(broad.check(base, PORT), 'address', base);
  for (const cidr of ['1.2.3.4/24', '1.2.3.4/33', '1.2.3.04', '1.2.3.4/a', '1.2.3.4/1/1']) {
    assert.throws(() => policy({ UDP_ALLOW_CIDRS: cidr }));
  }
  for (const ports of ['0', '65536', '2-1', '080', '1-65536', '*']) assert.throws(() => policy({ UDP_ALLOW_PORTS: ports }));
});

test('session UDP limits are independent of TCP, rate-limited, and restored from old ledgers', () => {
  let now = 0;
  let on = true;
  const l = new Ledger({ ...DEFAULT_LIMITS, conns: 1, udpFlows: 1, udpRate: 2, udpBurst: 2 }, { now: () => now, enabled: () => on });
  assert.ok(l.openConn().ok && l.openUdp().ok);
  assert.equal(l.openUdp().reason, 'udp-flows');
  l.closeUdp();
  assert.ok(l.openUdp().ok);
  assert.ok(l.udp().ok && l.udp().ok);
  assert.equal(l.udp().reason, 'udp-rate');
  now = 500;
  assert.ok(l.udp().ok);
  on = false;
  assert.equal(l.udp().reason, 'disabled');
  assert.equal(l.openUdp().reason, 'disabled');
  const state = structuredClone(l.state);
  delete state.udpAt; delete state.udpTokens; delete state.udpFlows;
  assert.equal(new Ledger(DEFAULT_LIMITS, { state }).counters().udpFlows, 0);
  assert.equal(limitsFrom({ LIMIT_UDP_FLOWS: '1000000' }).udpFlows, 32);
});

test('TCP-only platforms refuse UDP without opening sockets or ending their lane', async () => {
  const t = setup({ udp: false });
  assert.equal(t.hello.udp, false);
  assert.equal(t.hello.udpFlows, 0);
  await t.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  assert.equal(t.frames().at(-1).reason, 'platform');
  assert.equal(t.sockets.length, 0);
  assert.equal(t.l.closed, false);
  t.l.end('done');
});

test('policy is checked before the UDP factory, and a flow cannot change destination', async () => {
  const t = setup();
  assert.equal(t.hello.udp, true);
  assert.equal(t.hello.maxUdpData, MAX_UDP);
  for (const [id, ip, port] of [[1, '127.0.0.1', PORT], [2, '169.254.169.254', PORT], [3, IP, 53], [4, '93.184.215.16', PORT]]) {
    await t.msg(encode.udpSend(id, ip, port, Uint8Array.of(1)));
  }
  assert.equal(t.sockets.length, 0);
  await t.msg(encode.udpSend(5, IP, PORT, Uint8Array.of(1)));
  assert.equal(t.sockets.length, 1);
  await t.msg(encode.udpSend(5, '93.184.215.15', PORT, Uint8Array.of(2)));
  assert.equal(t.frames().at(-1).reason, 'address');
  assert.ok(t.sockets[0].closed);
  assert.equal(t.ledger.counters().udpFlows, 0);
  await t.msg(encode.udpClose(999));
  assert.equal(t.l.closed, false, 'unknown close is harmless');
  t.l.end('done');
});

test('UDP datagram boundaries, receive sizes, explicit close, and idle cleanup', async () => {
  let now = 0;
  const t = setup({ now: () => now, udpIdleMs: 1000 });
  await t.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(1, 2)));
  await t.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(3)));
  assert.deepEqual(t.sockets[0].written, [Uint8Array.of(1, 2), Uint8Array.of(3)]);
  t.sockets[0].receive(Uint8Array.of(4, 5));
  t.sockets[0].receive(Uint8Array.of(6));
  t.sockets[0].receive(new Uint8Array(MAX_UDP + 1));
  await until(() => t.frames().filter((f) => f.type === 'udpRecv').length === 2);
  assert.deepEqual(t.frames().filter((f) => f.type === 'udpRecv').map((f) => f.data), [Uint8Array.of(4, 5), Uint8Array.of(6)]);
  now = 1000;
  t.l.tick();
  assert.ok(t.sockets[0].closed);
  assert.equal(t.ledger.counters().udpFlows, 0);
  await t.msg(encode.udpSend(2, IP, PORT, Uint8Array.of(7)));
  await t.msg(encode.udpClose(2));
  assert.ok(t.sockets[1].closed);
  t.l.end('done');
});

test('session flow limit is shared across lanes; rate and lane termination release sockets', async () => {
  const ledger = new Ledger({ ...DEFAULT_LIMITS, udpFlows: 1, udpRate: 1, udpBurst: 1 });
  const a = setup({ ledger });
  const b = setup({ ledger, lane: 1 });
  await a.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  await b.msg(encode.udpSend(2, IP, PORT, Uint8Array.of(2)));
  assert.equal(b.frames().at(-1).reason, 'limit');
  assert.equal(b.sockets.length, 0);
  await a.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(3)));
  assert.equal(a.frames().at(-1).reason, 'limit');
  assert.ok(a.sockets[0].closed);
  assert.equal(ledger.counters().udpFlows, 0);
  a.l.end('done'); b.l.end('done');
});

test('pending UDP sends and receives stay bounded', async () => {
  const out = setup({ blockedOpen: true });
  const promises = [];
  for (let n = 0; n < UDP_QUEUE_MAX * 2; n++) promises.push(out.msg(encode.udpSend(n % 8, IP, PORT, new Uint8Array(MAX_UDP))));
  assert.ok(out.l.udpQueued <= UDP_QUEUE_MAX);
  assert.ok([...out.l.udpFlows.values()].every((c) => c.queued <= UDP_FLOW_QUEUE_MAX));
  out.l.end('done');
  await Promise.all(promises);
  assert.equal(out.ledger.counters().udpFlows, 0);
  const incoming = setup();
  await incoming.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  for (let n = 0; n < UDP_QUEUE_MAX * 2; n++) incoming.sockets[0].receive(new Uint8Array(MAX_UDP));
  assert.ok(incoming.l.udpQueued <= UDP_FLOW_QUEUE_MAX);
  await incoming.l.udpFlows.get(1).receives;
  assert.equal(incoming.frames().filter((f) => f.type === 'udpRecv').length, UDP_FLOW_QUEUE_MAX);
  incoming.l.end('done');
});

test('kill switch, socket errors and total-byte limit close UDP flows', async () => {
  let on = true;
  const t = setup({ ledger: new Ledger(DEFAULT_LIMITS, { enabled: () => on }) });
  await t.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  on = false;
  await t.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(2)));
  assert.equal(t.l.closed, true);
  assert.ok(t.sockets[0].closed);
  assert.equal(t.ledger.counters().udpFlows, 0);
  const e = setup();
  await e.msg(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  e.sockets[0].fail(new Error('network down'));
  assert.equal(e.frames().at(-1).reason, 'unreachable');
  assert.equal(e.ledger.counters().udpFlows, 0);
  e.l.end('done');
  const bytes = setup({ ledger: new Ledger({ ...DEFAULT_LIMITS, bytes: GRANT }) });
  for (let n = 0; n < 50 && !bytes.l.closed; n++) await bytes.msg(encode.udpSend(1, IP, PORT, new Uint8Array(MAX_UDP)));
  assert.equal(bytes.l.closed, true);
  assert.ok(bytes.sockets[0].closed);
  assert.equal(bytes.ledger.counters().udpFlows, 0);
});

test('gateway-direction datagrams on a client lane are rejected', async () => {
  const t = setup();
  await t.msg(encode.udpRecv(9, Uint8Array.of(1)));
  assert.equal(t.l.closed, true);
  const malformed = setup();
  await malformed.msg(new Uint8Array(HEADER + 1));
  assert.equal(malformed.l.closed, true);
});
