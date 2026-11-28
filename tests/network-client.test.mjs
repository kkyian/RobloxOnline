import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as immediate } from 'node:timers/promises';
import { GatewayClient, UDP_MAX_DATA, WINDOW } from '../node/relay.mjs';
import { gatewayUrl, guestLaunchUrl } from '../node/gateway-url.mjs';

const OP = { CONNECT: 0x01, UDP_SEND: 0x08, UDP_CLOSE: 0x09, CONNECTED: 0x81, CLOSE: 0x85, UDP_RECV: 0x88, UDP_REFUSED: 0x89 };
const bytes = (op, id, payload = []) => {
  const result = new Uint8Array(5 + payload.length);
  result[0] = op;
  new DataView(result.buffer).setUint32(1, id);
  result.set(payload, 5);
  return result;
};
const idOf = (packet) => new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(1);
const udp = (id, { ip = [128, 116, 1, 2], port = 50000, data = [1] } = {}) => bytes(OP.UDP_SEND, id, [...ip, port >>> 8, port & 255, ...data]);
const tcp = (id) => bytes(OP.CONNECT, id, [93, 184, 215, 14, 0, 80]);
const binary = (socket) => socket.sent.filter((item) => typeof item !== 'string');
const settle = async () => { await immediate(); await immediate(); };

function harness(t, { laneConns = 5, now = () => Date.now() } = {}) {
  const sockets = [];
  const requests = [];
  class Socket {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.bufferedAmount = 0;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) {
      if (this.closed) throw new Error('socket closed');
      this.sent.push(typeof data === 'string' ? data : new Uint8Array(data).slice());
    }
    emit(data) {
      this.onmessage?.({ data: typeof data === 'string' ? data : new Uint8Array(data).slice().buffer });
    }
    hello(options = {}) {
      this.emit(JSON.stringify({ type: 'hello', v: 1, window: WINDOW, maxData: 16384, laneConns, ...options }));
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.onclose?.();
    }
  }
  const client = new GatewayClient('https://relay.example.test', {
    WebSocketImpl: Socket,
    now,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({ token: 'synthetic-test-token', expires: Date.now() + 600000, lanes: 8, laneConns }) };
    },
  });
  t.after(() => client.close());
  return {
    client, sockets, requests,
    async startUdp(id = 7) {
      client.fromMachine([udp(id)]);
      await settle();
      assert.equal(sockets.length, 1);
      sockets[0].hello({ udp: true, udpFlows: 32 });
      assert.equal(binary(sockets[0]).length, 1);
      sockets[0].sent = [];
      return sockets[0];
    },
  };
}

test('legacy hello receives no unknown UDP operations and still carries TCP', async (t) => {
  const h = harness(t);
  h.client.fromMachine(Array.from({ length: 10 }, () => udp(7)));
  await settle();
  const socket = h.sockets[0];
  socket.hello();
  assert.equal(binary(socket).length, 0);
  assert.equal(h.client.status().udp, false);
  assert.equal(h.client.status().udpFlows, 0);
  assert(h.client.take().every((packet) => packet[0] === OP.UDP_REFUSED));
  h.client.fromMachine([udp(8), tcp(100)]);
  assert.deepEqual(binary(socket).map((packet) => packet[0]), [OP.CONNECT]);
  assert.equal(h.sockets.length, 1);
});

test('datagrams queued before hello are bounded and normal sending resumes', async (t) => {
  const h = harness(t);
  h.client.fromMachine(Array.from({ length: 100 }, (_, n) => udp(7, { data: [n] })));
  await settle();
  const socket = h.sockets[0];
  assert.equal(binary(socket).length, 0);
  socket.hello({ udp: true });
  assert.equal(binary(socket).length, 64);
  assert.deepEqual(binary(socket).map((packet) => packet.at(-1)), Array.from({ length: 64 }, (_, n) => n));
  h.client.fromMachine([udp(7, { data: [200] })]);
  assert.equal(binary(socket).length, 65);
  assert.equal(binary(socket).at(-1).at(-1), 200);
});

test('UDP flow ids stay bound to one remote until closed', async (t) => {
  const h = harness(t);
  const socket = await h.startUdp();
  h.client.fromMachine([udp(7, { ip: [128, 116, 1, 3] })]);
  assert.equal(binary(socket).length, 0);
  assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_REFUSED, 0, 0, 0, 7, 3]]);
  h.client.fromMachine([bytes(OP.UDP_CLOSE, 7)]);
  assert.equal(h.client.status().udpFlows, 0);
  assert.equal(binary(socket).at(-1)[0], OP.UDP_CLOSE);
  h.client.fromMachine([udp(7, { ip: [128, 116, 1, 3], port: 50001, data: [3] })]);
  assert.equal(binary(socket).at(-1)[0], OP.UDP_SEND);
  assert.equal(binary(socket).at(-1)[8], 3);
});

test('unknown and cross-lane incoming UDP never reach the machine', async (t) => {
  const h = harness(t, { laneConns: 1 });
  const first = await h.startUdp();
  h.client.fromMachine([tcp(100), tcp(101)]);
  await settle();
  assert.equal(h.sockets.length, 2);
  const second = h.sockets[1];
  second.hello({ udp: true });
  first.emit(bytes(OP.UDP_RECV, 999, [10]));
  second.emit(bytes(OP.UDP_RECV, 7, [11]));
  second.emit(bytes(OP.UDP_REFUSED, 7, [3]));
  assert.deepEqual(h.client.take(), []);
  assert.equal(h.client.status().udpFlows, 1);
  first.emit(bytes(OP.UDP_RECV, 7, [12]));
  assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_RECV, 0, 0, 0, 7, 12]]);
});

test('empty, oversized, malformed, and zero-port UDP frames are rejected', async (t) => {
  const h = harness(t);
  const socket = await h.startUdp();
  h.client.fromMachine([
    udp(8, { data: [] }),
    udp(9, { data: new Uint8Array(UDP_MAX_DATA + 1) }),
    udp(10, { port: 0 }),
    bytes(OP.UDP_SEND, 11, [128, 116, 1]),
  ]);
  assert.equal(binary(socket).length, 0);
  assert.equal(h.client.take().length, 4);
  for (const frame of [bytes(OP.UDP_RECV, 7), bytes(OP.UDP_RECV, 7, new Uint8Array(UDP_MAX_DATA + 1)), bytes(OP.UDP_REFUSED, 7, [0]), bytes(OP.UDP_REFUSED, 7, [8]), bytes(OP.UDP_REFUSED, 7, [1, 2])]) socket.emit(frame);
  assert.deepEqual(h.client.take(), []);
  assert.equal(h.client.status().udpFlows, 1);
  h.client.fromMachine([udp(7, { data: new Uint8Array(UDP_MAX_DATA) })]);
  assert.equal(binary(socket).at(-1).length, 11 + UDP_MAX_DATA);
  socket.emit(bytes(OP.UDP_RECV, 7, new Uint8Array(UDP_MAX_DATA)));
  assert.equal(h.client.take()[0].length, 5 + UDP_MAX_DATA);
});

test('backpressure drops UDP without poisoning a flow and recovers', async (t) => {
  const h = harness(t);
  const socket = await h.startUdp();
  socket.bufferedAmount = WINDOW + 1;
  h.client.fromMachine([udp(7, { data: [2] })]);
  assert.equal(binary(socket).length, 0);
  assert.deepEqual(h.client.take(), []);
  assert.equal(h.client.status().udpFlows, 1);
  socket.bufferedAmount = 0;
  h.client.fromMachine([udp(7, { data: [3] })]);
  assert.equal(binary(socket).length, 1);
  assert.equal(binary(socket)[0].at(-1), 3);
});

test('incoming UDP queues are bounded and draining restores capacity', async (t) => {
  const h = harness(t);
  const socket = await h.startUdp();
  for (let n = 0; n < 100; n++) socket.emit(bytes(OP.UDP_RECV, 7, [n]));
  const delivered = h.client.take();
  assert.equal(delivered.length, 64);
  assert.deepEqual(delivered.map((packet) => packet.at(-1)), Array.from({ length: 64 }, (_, n) => n));
  socket.emit(bytes(OP.UDP_RECV, 7, [200]));
  assert.equal(h.client.take()[0].at(-1), 200);
});

test('lane closure cleans TCP and UDP and ignores late packets', async (t) => {
  const h = harness(t);
  const socket = await h.startUdp();
  h.client.fromMachine([udp(8), tcp(100)]);
  socket.emit(bytes(OP.CONNECTED, 100));
  h.client.take();
  socket.close();
  assert.equal(h.client.status().udpFlows, 0);
  assert.equal(h.client.status().conns, 0);
  assert.equal(h.client.status().open, 0);
  assert.deepEqual(h.client.take().map((packet) => [packet[0], idOf(packet), packet[5]]).sort((a, b) => a[1] - b[1]), [[OP.UDP_REFUSED, 7, 7], [OP.UDP_REFUSED, 8, 7], [OP.CLOSE, 100, 1]]);
  socket.emit(bytes(OP.UDP_RECV, 7, [1]));
  assert.deepEqual(h.client.take(), []);
});

test('a later same-id UDP send recreates transport state after a transient refusal', async (t) => {
  for (const reason of [1, 4, 7]) {
    const h = harness(t);
    const socket = await h.startUdp();
    socket.emit(bytes(OP.UDP_REFUSED, 7, [reason]));
    assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_REFUSED, 0, 0, 0, 7, reason]]);
    assert.equal(h.client.status().udpFlows, 0);
    socket.emit(bytes(OP.UDP_RECV, 7, [99]));
    assert.deepEqual(h.client.take(), []);
    // Rust decides when retry is due. The client does not replay the packet
    // that failed or keep an old destination mapping alive during cooldown.
    h.client.fromMachine([udp(7, { data: [2] })]);
    assert.equal(h.client.status().udpFlows, 1);
    assert.deepEqual(binary(socket).map((packet) => [packet[0], idOf(packet), packet.at(-1)]), [[OP.UDP_SEND, 7, 2]]);
    socket.emit(bytes(OP.UDP_RECV, 7, [3]));
    assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_RECV, 0, 0, 0, 7, 3]]);
  }
});

test('UDP recovers on the same guest id after a restarted gateway rejects its old session', async (t) => {
  let now = 0;
  const h = harness(t, { now: () => now });
  const old = await h.startUdp();
  old.close();
  assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_REFUSED, 0, 0, 0, 7, 7]]);
  h.client.fromMachine([udp(7, { data: [2] })]);
  await settle();
  const refused = h.sockets[1];
  refused.onerror();
  assert.equal(refused.closed, true);
  assert.equal(h.client.status().state, 'unreachable');
  assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_REFUSED, 0, 0, 0, 7, 7]]);
  h.client.fromMachine([udp(7, { data: [3] })]);
  assert.equal(h.sockets.length, 2);
  h.client.take();
  now = 1000;
  h.client.fromMachine([udp(7, { data: [4] })]);
  await settle();
  const current = h.sockets[2];
  current.hello({ udp: true });
  assert.equal(h.requests.length, 2, 'failed upgrade renews the session');
  assert.deepEqual(binary(current).map((packet) => [packet[0], idOf(packet), packet.at(-1)]), [[OP.UDP_SEND, 7, 4]]);
  old.emit(bytes(OP.UDP_RECV, 7, [98]));
  refused.emit(bytes(OP.UDP_RECV, 7, [99]));
  assert.deepEqual(h.client.take(), []);
  current.emit(bytes(OP.UDP_RECV, 7, [5]));
  assert.deepEqual(h.client.take().map((packet) => [...packet]), [[OP.UDP_RECV, 0, 0, 0, 7, 5]]);
  assert.equal(h.client.status().udpFlows, 1);
});

test('reset drops pending data and does not leak the before-hello quota', async (t) => {
  const h = harness(t);
  h.client.fromMachine(Array.from({ length: 64 }, () => udp(7)));
  await settle();
  const old = h.sockets[0];
  h.client.reset();
  assert.equal(old.closed, true);
  assert.deepEqual(h.client.take(), []);
  assert.equal(h.client.status().udpFlows, 0);
  h.client.fromMachine(Array.from({ length: 100 }, () => udp(8)));
  await settle();
  const current = h.sockets[1];
  old.hello({ udp: true });
  old.emit(bytes(OP.UDP_RECV, 7, [1]));
  current.hello({ udp: true });
  assert.equal(binary(old).length, 0);
  assert.equal(binary(current).length, 64);
  assert.deepEqual(h.client.take(), []);
});

test('gateway URL permits HTTPS and explicit HTTP loopback only', () => {
  assert.equal(gatewayUrl('https://relay.example.test/'), 'https://relay.example.test');
  assert.equal(gatewayUrl('https://relay.example.test/path///'), 'https://relay.example.test/path');
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) assert.equal(gatewayUrl(`http://${host}:8787/`), `http://${host}:8787`);
  for (const url of ['http://relay.example.test', 'http://192.168.1.1', 'http://localhost.example.test', 'ws://localhost:8787', 'wss://relay.example.test', 'file:///tmp/relay', 'javascript:alert(1)']) assert.throws(() => gatewayUrl(url));
});

test('gateway URL rejects credentials, queries and fragments including empty delimiters', () => {
  for (const url of ['https://name@relay.example.test', 'http://name:password@localhost:8787', 'https://relay.example.test/?token=test', 'https://relay.example.test/#secret', 'https://relay.example.test/?', 'https://relay.example.test/#']) assert.throws(() => gatewayUrl(url), url);
});

test('launcher forwards the approved gateway and its own version only', () => {
  const source = new URL('https://kkyian.github.io/RobloxOnline/?prepare=1&auto=1&buildToken=private&threads=1&v=wrong');
  source.searchParams.set('gateway', 'https://relay.example.test/path/');
  const launch = guestLaunchUrl(source.href);
  assert.equal(launch.origin + launch.pathname, 'https://kkyian.github.io/RobloxOnline/app/');
  assert.equal(launch.searchParams.get('gateway'), 'https://relay.example.test/path');
  assert.equal(launch.searchParams.get('v'), 'net2');
  assert.deepEqual([...launch.searchParams.keys()].sort(), ['gateway', 'v']);
});

test('offline explicitly overrides gateway and never forwards build controls', () => {
  const launch = guestLaunchUrl('https://kkyian.github.io/RobloxOnline/?net=offline&gateway=javascript:bad&prepare=1&buildToken=private&v=wrong');
  assert.equal(launch.searchParams.get('net'), 'offline');
  assert.equal(launch.searchParams.get('v'), 'net2');
  assert.deepEqual([...launch.searchParams.keys()].sort(), ['net', 'v']);
  assert.throws(() => guestLaunchUrl('https://kkyian.github.io/RobloxOnline/?gateway=http://192.168.1.1'));
});
