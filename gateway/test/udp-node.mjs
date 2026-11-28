import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';
import { WebSocket } from 'ws';
import { startGateway, nodeDatagram, nodeSocket, MAX_UDP_SOCKETS } from '../src/node.mjs';
import { decode, encode } from '../src/protocol.mjs';
import { GatewayClient } from '../../node/relay.mjs';

const ORIGIN = 'http://127.0.0.1:8080';
const IP = '93.184.215.14';
const PORT = 50000;
const tick = () => new Promise((ok) => setTimeout(ok, 5));
async function until(condition, label, ms = 5000) {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) throw new Error(`timed out: ${label}`); await tick(); }
}

const udpEcho = createSocket('udp4');
let lastClient;
udpEcho.on('message', (data, info) => { lastClient = info; udpEcho.send(data, info.port, info.address); });
await new Promise((ok) => udpEcho.bind(0, '127.0.0.1', ok));
const tcpEcho = createServer({ allowHalfOpen: true }, (socket) => { socket.on('error', () => {}); socket.pipe(socket); });
await new Promise((ok) => tcpEcho.listen(0, '127.0.0.1', ok));
const opened = [];
const gateway = await startGateway({
  port: 0,
  vars: { TOKEN_SECRET: 'u'.repeat(48), ALLOWED_ORIGINS: ORIGIN, UDP_ALLOW_CIDRS: `${IP}/32`, UDP_ALLOW_PORTS: String(PORT), LIMIT_UDP_FLOWS: '2' },
  connect: ({ hostname, port }) => {
    assert.equal(hostname, IP); assert.equal(port, 443);
    return nodeSocket({ hostname: '127.0.0.1', port: tcpEcho.address().port });
  },
  connectUdp: ({ hostname, port, ...callbacks }) => {
    opened.push({ hostname, port });
    assert.equal(hostname, IP); assert.equal(port, PORT);
    // Only the test factory maps the policy-approved public destination.
    return nodeDatagram({ hostname: '127.0.0.1', port: udpEcho.address().port, ...callbacks });
  },
  log: () => {},
});
after(async () => {
  await gateway.close();
  await new Promise((ok) => udpEcho.close(ok));
  await new Promise((ok) => tcpEcho.close(ok));
});

function machine(url = gateway.url, origin = ORIGIN) {
  const client = new GatewayClient(url, { origin });
  const frames = [];
  const pull = () => { for (const frame of client.take()) frames.push(decode(frame)); return frames; };
  return { client, frames, pull, send: (...frames) => client.fromMachine(frames) };
}

test('real UDP round trip through signed WebSocket session preserves datagrams', async () => {
  const m = machine();
  const payloads = [Uint8Array.of(0, 255, 1), Uint8Array.of(2), new Uint8Array(1472).fill(3)];
  for (const payload of payloads) m.send(encode.udpSend(101, IP, PORT, payload));
  await until(() => m.pull().filter((f) => f.type === 'udpRecv').length === payloads.length, 'UDP echo');
  assert.deepEqual(m.frames.filter((f) => f.type === 'udpRecv').map((f) => f.data), payloads);
  assert.equal(m.client.status().udp, true);
  assert.equal(gateway.udpSockets.size, 1);
  assert.deepEqual(opened.at(-1), { hostname: IP, port: PORT });
  m.send(encode.udpClose(101));
  await until(() => gateway.udpSockets.size === 0, 'explicit UDP close');
  m.client.close();
});

test('TCP and UDP can use the same machine id without mixing their traffic', async () => {
  const m = machine();
  m.send(encode.connect(7, IP, 443), encode.udpSend(7, IP, PORT, Uint8Array.of(9)));
  await until(() => m.pull().some((f) => f.type === 'connected' && f.id === 7) && m.frames.some((f) => f.type === 'udpRecv'), 'both protocols connected');
  m.send(encode.data(7, Uint8Array.of(4, 5), false));
  await until(() => m.pull().some((f) => f.type === 'data' && f.id === 7), 'TCP echo');
  assert.deepEqual(m.frames.find((f) => f.type === 'data').data, Uint8Array.of(4, 5));
  assert.deepEqual(m.frames.find((f) => f.type === 'udpRecv').data, Uint8Array.of(9));
  m.send(encode.close(7, true, false), encode.udpClose(7));
  m.client.close();
  await until(() => gateway.udpSockets.size === 0, 'socket release');
});

test('private, unlisted, and wrong-port datagrams are refused before any socket', async () => {
  const before = opened.length;
  const m = machine();
  m.send(
    encode.udpSend(1, '127.0.0.1', PORT, Uint8Array.of(1)),
    encode.udpSend(2, '169.254.169.254', PORT, Uint8Array.of(1)),
    encode.udpSend(3, '93.184.215.15', PORT, Uint8Array.of(1)),
    encode.udpSend(4, IP, 53, Uint8Array.of(1)),
  );
  await until(() => m.pull().filter((f) => f.type === 'udpRefused').length === 4, 'UDP policy refusals');
  assert.deepEqual(m.frames.map((f) => f.reason), ['address', 'address', 'address', 'port']);
  assert.equal(opened.length, before);
  assert.equal(gateway.udpSockets.size, 0);
  m.client.close();
});

test('closing a WebSocket lane releases its UDP socket and session flow', async () => {
  const m = machine();
  m.send(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  await until(() => m.pull().some((f) => f.type === 'udpRecv'), 'UDP echo');
  const ledger = [...gateway.sessions.values()].find((item) => item.counters().udpFlows === 1);
  assert.ok(ledger);
  m.client.close();
  await until(() => ledger.counters().udpFlows === 0 && gateway.udpSockets.size === 0, 'lane cleanup');
});

test('connected Node UDP socket ignores packets from another source port', async () => {
  const got = [];
  const errors = [];
  const s = nodeDatagram({ hostname: '127.0.0.1', port: udpEcho.address().port, onMessage: (data) => got.push(Buffer.from(data).toString()), onError: (error) => errors.push(error) });
  const rogue = createSocket('udp4');
  try {
    await s.opened;
    await s.send(Buffer.from('hello'));
    await until(() => got.length === 1, 'initial reply');
    const target = { ...lastClient };
    await new Promise((ok, no) => rogue.send(Buffer.from('wrong source'), target.port, '127.0.0.1', (error) => error ? no(error) : ok()));
    await new Promise((ok, no) => udpEcho.send(Buffer.from('right source'), target.port, '127.0.0.1', (error) => error ? no(error) : ok()));
    await until(() => got.length === 2, 'connected peer reply');
    await new Promise((ok) => setTimeout(ok, 40));
    assert.deepEqual(got, ['hello', 'right source']);
    assert.deepEqual(errors, []);
  } finally { s.close(); await new Promise((ok) => rogue.close(ok)); }
});

test('TCP-only gateway reports UDP unavailable and gracefully refuses its frames', async () => {
  const tcpOnly = await startGateway({ port: 0, vars: { TOKEN_SECRET: 't'.repeat(48), ALLOWED_ORIGINS: ORIGIN }, log: () => {} });
  let ws;
  try {
    const health = await (await fetch(tcpOnly.url + '/health')).json();
    assert.equal(health.udp, false);
    const response = await fetch(tcpOnly.url + '/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' });
    const session = await response.json();
    assert.equal(session.udp, false);
    const frames = [];
    const controls = [];
    ws = new WebSocket(`${tcpOnly.url.replace('http:', 'ws:')}/lane?token=${encodeURIComponent(session.token)}&lane=0`, { headers: { origin: ORIGIN } });
    ws.on('message', (data, binary) => binary ? frames.push(decode(data)) : controls.push(JSON.parse(data.toString())));
    await until(() => controls.some((m) => m.type === 'hello'), 'hello');
    assert.equal(controls[0].udp, false);
    ws.send(encode.udpSend(9, IP, PORT, Uint8Array.of(1)));
    await until(() => frames.length === 1, 'UDP refusal');
    assert.equal(frames[0].reason, 'platform');
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(tcpOnly.udpSockets.size, 0);
  } finally { ws?.terminate(); await tcpOnly.close(); }
});

test('a foreign origin cannot acquire a UDP session', async () => {
  const m = machine(gateway.url, 'https://foreign.example');
  m.send(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
  await until(() => m.pull().some((f) => f.type === 'udpRefused'), 'foreign origin refusal');
  assert.equal(m.frames[0].reason, 'down');
  assert.match(m.client.status().lastError, /403/);
  m.client.close();
});

test('global UDP socket cap holds across separate signed sessions and recovers on close', async () => {
  let factories = 0;
  let closed = 0;
  const capped = await startGateway({
    port: 0,
    vars: { TOKEN_SECRET: 'g'.repeat(48), ALLOWED_ORIGINS: ORIGIN, UDP_ALLOW_CIDRS: `${IP}/32`, UDP_ALLOW_PORTS: String(PORT), LIMIT_UDP_FLOWS: '32' },
    connectUdp: ({ onMessage }) => {
      factories++;
      let ended = false;
      return { opened: Promise.resolve({}), async send(data) { onMessage(data); }, close() { if (!ended) { ended = true; closed++; } } };
    },
    log: () => {},
  });
  const clients = [];
  try {
    for (let count = 0; count < MAX_UDP_SOCKETS; count += 32) {
      const m = machine(capped.url);
      clients.push(m);
      for (let id = 1; id <= 32; id++) m.send(encode.udpSend(id, IP, PORT, Uint8Array.of(id)));
      await until(() => m.pull().filter((f) => f.type === 'udpRecv').length === 32, '32 flows in one session');
    }
    assert.equal(capped.udpSockets.size, MAX_UDP_SOCKETS);
    const denied = machine(capped.url);
    clients.push(denied);
    denied.send(encode.udpSend(1, IP, PORT, Uint8Array.of(1)));
    await until(() => denied.pull().some((f) => f.type === 'udpRefused'), 'global cap refusal');
    assert.equal(denied.frames[0].reason, 'limit');
    assert.equal(factories, MAX_UDP_SOCKETS, 'no socket factory beyond the cap');
    clients[0].client.close();
    await until(() => capped.udpSockets.size === MAX_UDP_SOCKETS - 32, 'first session released');
    denied.send(encode.udpSend(2, IP, PORT, Uint8Array.of(2)));
    await until(() => denied.pull().some((f) => f.type === 'udpRecv' && f.id === 2), 'capacity reused');
    assert.equal(factories, MAX_UDP_SOCKETS + 1);
  } finally {
    for (const m of clients) m.client.close();
    await capped.close();
  }
  assert.equal(closed, factories);
});
