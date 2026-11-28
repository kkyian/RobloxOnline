import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { udpRefusalDiagnostics, MAX_UDP_DIAGNOSTIC_EVENTS } from '../src/udp-diagnostics.mjs';
import { BLOCKED, udpPolicyFrom } from '../src/policy.mjs';
import { Lane } from '../src/lane.mjs';
import { Ledger, DEFAULT_LIMITS } from '../src/ledger.mjs';
import { decode, encode } from '../src/protocol.mjs';
import { startGateway } from '../src/node.mjs';

const IP = '93.184.215.14';
const ORIGIN = 'http://127.0.0.1:8080';
const payload = new TextEncoder().encode('synthetic-payload-must-not-be-logged');

test('UDP destination diagnostics are opt-in and literal-loopback-only', () => {
  for (const host of ['127.0.0.1', '::1']) {
    assert.equal(udpRefusalDiagnostics({ host }), null);
    assert.equal(udpRefusalDiagnostics({ enabled: '1', host }), null);
    assert.equal(typeof udpRefusalDiagnostics({ enabled: true, host }), 'function');
  }
  for (const host of ['0.0.0.0', '::', 'localhost', '127.0.0.2', '93.184.215.14', undefined]) {
    assert.equal(udpRefusalDiagnostics({ enabled: true, host }), null);
  }
});

test('UDP diagnostics whitelist metadata and omit private or malformed destinations', () => {
  const events = [];
  const log = udpRefusalDiagnostics({ enabled: true, host: '127.0.0.1', log: (event) => events.push(event) });
  log({ ip: IP, port: 53, reason: 'port', payload, id: 42, token: 'synthetic-token', sid: 'synthetic-session' });
  assert.deepEqual(events, [{ event: 'udp-policy-refusal', ip: IP, port: 53, reason: 'port' }]);
  for (const [ip] of BLOCKED) log({ ip, port: 50000, reason: 'address' });
  for (const ip of ['host.example', '1.2.3.04', '1.2.3.4\n', null, 0]) log({ ip, port: 50000, reason: 'address' });
  for (const port of [0, 65536, -1, 2.5, NaN, '53']) log({ ip: IP, port, reason: 'port' });
  log({ ip: IP, port: 50000, reason: 'unreachable' });
  assert.equal(events.length, 1);
  const serialized = JSON.stringify(events);
  for (const secret of ['synthetic-token', 'synthetic-session', new TextDecoder().decode(payload)]) assert(!serialized.includes(secret));
});

test('UDP diagnostic tuples are deduplicated and bounded across the process', () => {
  const events = [];
  const log = udpRefusalDiagnostics({ enabled: true, host: '127.0.0.1', log: (event) => events.push(event) });
  for (let n = 1; n <= MAX_UDP_DIAGNOSTIC_EVENTS + 8; n++) {
    const metadata = { ip: `8.8.8.${n}`, port: 50000, reason: 'address' };
    log(metadata); log(metadata);
  }
  assert.equal(events.length, MAX_UDP_DIAGNOSTIC_EVENTS);
});

test('a broken diagnostic sink cannot affect UDP policy refusal', async () => {
  const sent = [];
  const lane = new Lane({
    send: (frame) => sent.push(frame), close: () => {},
    connect: () => { throw new Error('no TCP expected'); },
    connectUdp: () => { throw new Error('a refused destination must not create a socket'); },
    udpPolicy: udpPolicyFrom({ UDP_ALLOW_CIDRS: `${IP}/32`, UDP_ALLOW_PORTS: '50000' }),
    onUdpDiagnostic: () => { throw new Error('diagnostic failure'); },
    resolver: async () => { throw new Error('no DNS expected'); }, ledger: new Ledger(), tickMs: 0, log: () => {},
  });
  lane.start();
  await lane.onMessage(encode.udpSend(1, IP, 53, payload));
  assert.equal(decode(sent.at(-1)).reason, 'port');
  assert.equal(lane.counters.refused['udp-port'], 1);
  assert.equal(lane.closed, false);
  lane.end('done');
});

function flowSetup({ rate = 200, blockedOpen = false, openError = null, now = Date.now, flowLimit = 16 } = {}) {
  const events = [];
  let receive, fail, rejectOpen;
  const lane = new Lane({
    send: () => {}, close: () => {}, connect: () => { throw new Error('no TCP'); },
    connectUdp: (callbacks) => {
      if (openError) throw openError;
      receive = callbacks.onMessage; fail = callbacks.onError;
      return { opened: blockedOpen ? new Promise((resolve, reject) => { rejectOpen = reject; }) : Promise.resolve({}), send: async () => {}, close: () => rejectOpen?.(new Error('closed')) };
    },
    udpPolicy: udpPolicyFrom({ UDP_ALLOW_CIDRS: `${IP}/32`, UDP_ALLOW_PORTS: '50000' }),
    onUdpDiagnostic: udpRefusalDiagnostics({ enabled: true, host: '127.0.0.1', log: (event) => events.push(event) }),
    resolver: async () => { throw new Error('no DNS'); },
    ledger: new Ledger({ ...DEFAULT_LIMITS, udpRate: rate, udpBurst: 1 }, { now }),
    limits: { udpFlows: flowLimit }, now, udpIdleMs: 1000, tickMs: 0, log: () => {},
  });
  lane.start();
  return { lane, events, send: (id = 1) => lane.onMessage(encode.udpSend(id, IP, 50000, payload)), receive: (data = payload) => receive(data), fail: () => fail(new Error('synthetic-message-must-not-be-logged')) };
}

test('approved-flow diagnostics distinguish outbound and inbound rate loss', async () => {
  const outgoing = flowSetup({ rate: 1, now: () => 0 });
  await outgoing.send(); await outgoing.send();
  assert.deepEqual(outgoing.events, [{ event: 'udp-transport-drop', ip: IP, port: 50000, reason: 'send-rate-limit' }]);
  assert.equal(outgoing.lane.udpFlows.size, 1);
  assert.equal(outgoing.lane.counters.udpDropped, 1);
  assert.deepEqual(outgoing.lane.counters.refused, {});
  outgoing.lane.end('done');
  const incoming = flowSetup({ rate: 1, now: () => 0 });
  await incoming.send(); incoming.receive();
  await incoming.lane.udpFlows.get(1).receives;
  assert.deepEqual(incoming.events, [{ event: 'udp-transport-drop', ip: IP, port: 50000, reason: 'receive-rate-limit' }]);
  assert.equal(incoming.lane.udpFlows.size, 1, 'receive loss does not change existing flow handling');
  incoming.lane.end('done');
});

test('approved-flow diagnostics distinguish queue and flow limits', async () => {
  const queued = flowSetup({ blockedOpen: true });
  const pending = Array.from({ length: 9 }, () => queued.send());
  assert.equal(queued.lane.counters.udpDropped, 1);
  assert.equal(queued.events[0].reason, 'send-queue-limit');
  assert.equal(queued.lane.udpFlows.size, 1);
  assert.deepEqual(queued.lane.counters.refused, {});
  queued.lane.end('done');
  await Promise.all(pending);
  const flows = flowSetup({ flowLimit: 1 });
  await flows.send(); await flows.send(2);
  assert.deepEqual(flows.events, [{ event: 'udp-transport-drop', ip: IP, port: 50000, reason: 'flow-limit' }]);
  flows.lane.end('done');
});

test('opening diagnostics distinguish flow exhaustion from ended sessions and platform restrictions', async () => {
  const ended = flowSetup();
  ended.lane.ledger.state.ended = 'bytes';
  await ended.send();
  assert.deepEqual(ended.events, [], 'an ended byte budget is not flow exhaustion');
  assert.equal(ended.lane.counters.refused['udp-limit'], 1);
  ended.lane.end('done');

  const exhausted = flowSetup();
  exhausted.lane.ledger.state.udpFlows = DEFAULT_LIMITS.udpFlows;
  await exhausted.send();
  assert.equal(exhausted.events[0].reason, 'flow-limit');
  exhausted.lane.end('done');

  for (const [code, reason, diagnostic] of [
    ['LIMIT', 'limit', 'flow-limit'],
    ['PLATFORM', 'platform', null],
    ['ECONNREFUSED', 'unreachable', 'socket-unreachable'],
  ]) {
    const opening = flowSetup({ openError: Object.assign(new Error('synthetic-error-must-not-be-logged'), { code }) });
    await opening.send();
    assert.equal(opening.lane.counters.refused[`udp-${reason}`], 1);
    assert.deepEqual(opening.events, diagnostic ? [{ event: 'udp-transport-drop', ip: IP, port: 50000, reason: diagnostic }] : []);
    opening.lane.end('done');
  }
});

test('approved-flow diagnostics distinguish idle expiry and socket errors without error contents', async () => {
  let now = 0;
  const idle = flowSetup({ now: () => now });
  await idle.send(); now = 1000; idle.lane.tick();
  assert.equal(idle.events[0].reason, 'flow-idle');
  idle.lane.end('done');
  const socket = flowSetup();
  await socket.send(); socket.fail();
  assert.deepEqual(socket.events, [{ event: 'udp-transport-drop', ip: IP, port: 50000, reason: 'socket-unreachable' }]);
  assert(!JSON.stringify(socket.events).includes('synthetic-message'));
  socket.lane.end('done');
});

test('Node gateway flag logs only public policy refusals and leaves decisions unchanged', async () => {
  for (const flag of [undefined, '0', '1']) {
    const events = [];
    let sockets = 0;
    const gateway = await startGateway({
      port: 0, host: '127.0.0.1',
      vars: { TOKEN_SECRET: 'synthetic-diagnostic-test-secret', ALLOWED_ORIGINS: ORIGIN, UDP_ALLOW_CIDRS: `${IP}/32`, UDP_ALLOW_PORTS: '50000', ...(flag === undefined ? {} : { UDP_REFUSAL_DIAGNOSTICS: flag }) },
      connectUdp: () => { sockets++; throw new Error('must not open'); },
      log: (event) => events.push(event),
    });
    let socket;
    try {
      const session = await (await fetch(gateway.url + '/session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' })).json();
      const frames = [];
      socket = new WebSocket(gateway.url.replace(/^http/, 'ws') + `/lane?token=${encodeURIComponent(session.token)}&lane=0`, { headers: { origin: ORIGIN } });
      socket.on('message', (data, binary) => frames.push(binary ? decode(new Uint8Array(data)) : JSON.parse(data.toString())));
      const until = async (condition) => {
        const deadline = Date.now() + 3000;
        while (!condition()) {
          if (Date.now() > deadline) throw new Error('diagnostic test timed out');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      await until(() => frames.some((frame) => frame.type === 'hello'));
      for (const [id, ip, port] of [[1, IP, 53], [2, '8.8.8.8', 50000], [3, '127.0.0.1', 50000]]) socket.send(encode.udpSend(id, ip, port, payload));
      await until(() => frames.filter((frame) => frame.type === 'udpRefused').length === 3);
      assert.deepEqual(frames.filter((frame) => frame.type === 'udpRefused').map((frame) => frame.reason), ['port', 'address', 'address']);
      const diagnosticEvents = events.filter((event) => event.event === 'udp-policy-refusal');
      assert.deepEqual(diagnosticEvents, flag === '1' ? [
        { event: 'udp-policy-refusal', ip: IP, port: 53, reason: 'port' },
        { event: 'udp-policy-refusal', ip: '8.8.8.8', port: 50000, reason: 'address' },
      ] : []);
      assert.equal(sockets, 0);
    } finally {
      socket?.terminate();
      await gateway.close();
    }
  }
});
