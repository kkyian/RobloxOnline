// Checks host TLS through the gateway without a Roblox account or guest
// credentials. Android's clock, trust store, and HTTPS path are not tested.
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import { GatewayClient } from '../node/relay.mjs';
import { gatewayUrl } from '../node/gateway-url.mjs';
import { decode, encode, MAX_DATA } from '../gateway/src/protocol.mjs';

const require = createRequire(new URL('../gateway/package.json', import.meta.url));
const { WebSocket } = require('ws');
const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const match = /^--(gateway|origin)=(.+)$/.exec(arg);
  if (!match) throw new Error('Use --gateway=URL and optionally --origin=URL');
  return match.slice(1);
}));
const endpoint = gatewayUrl(options.gateway ?? 'http://127.0.0.1:8787');
const origin = new URL(options.origin ?? 'http://127.0.0.1:8080').origin;
const host = 'www.roblox.com';
const listeners = new Set();
const client = new GatewayClient(endpoint, {
  origin, WebSocketImpl: WebSocket,
  onData: () => queueMicrotask(() => {
    for (const bytes of client.take()) {
      const frame = decode(bytes);
      if (frame) for (const listener of [...listeners]) listener(frame);
    }
  }),
});

function dnsQuery() {
  const labels = host.split('.').flatMap((label) => [label.length, ...Buffer.from(label)]);
  return Uint8Array.from([0x4e, 0x47, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...labels, 0, 0, 1, 0, 1]);
}

function ipv4Answers(bytes) {
  const data = Buffer.from(bytes);
  if (data.length < 12 || data.readUInt16BE(0) !== 0x4e47 || (data[3] & 15) !== 0) throw new Error('DNS reply failed validation');
  const skipName = (start) => {
    let at = start;
    for (let count = 0; count < 128; count++) {
      if (at >= data.length) throw new Error('DNS name is truncated');
      const length = data[at++];
      if (length === 0) return at;
      if ((length & 0xc0) === 0xc0) {
        if (at >= data.length) throw new Error('DNS pointer is truncated');
        return at + 1;
      }
      if (length > 63 || at + length > data.length) throw new Error('DNS label is invalid');
      at += length;
    }
    throw new Error('DNS name exceeds its bound');
  };
  const questions = data.readUInt16BE(4), answers = data.readUInt16BE(6);
  if (questions > 8 || answers > 64) throw new Error('DNS reply exceeds its record bound');
  let at = 12;
  for (let n = 0; n < questions; n++) { at = skipName(at) + 4; if (at > data.length) throw new Error('Truncated DNS question'); }
  const addresses = [];
  for (let n = 0; n < answers; n++) {
    at = skipName(at);
    if (at + 10 > data.length) throw new Error('Truncated DNS answer');
    const type = data.readUInt16BE(at), cls = data.readUInt16BE(at + 2), length = data.readUInt16BE(at + 8);
    at += 10;
    if (at + length > data.length) throw new Error('Truncated DNS address');
    if (type === 1 && cls === 1 && length === 4) addresses.push([...data.subarray(at, at + 4)].join('.'));
    at += length;
  }
  if (!addresses.length) throw new Error('DNS returned no IPv4 address');
  return [...new Set(addresses)];
}

async function resolveHost() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { listeners.delete(accept); reject(new Error('Gateway DNS timed out')); }, 20_000);
    const accept = (frame) => {
      if (frame.type !== 'dnsAnswer' || frame.id !== 1) return;
      clearTimeout(timer); listeners.delete(accept);
      try { resolve(ipv4Answers(frame.msg)); } catch (error) { reject(error); }
    };
    listeners.add(accept);
    client.fromMachine([encode.dns(1, dnsQuery())]);
  });
}

class GatewayStream extends Duplex {
  constructor(ip) {
    super();
    this.on('error', () => {});
    this.connected = new Promise((resolve, reject) => {
      this.timer = setTimeout(() => { reject(new Error('Gateway TCP connection timed out')); this.destroy(); }, 20_000);
      this.accept = (frame) => {
        if (frame.id !== 2) return;
        if (frame.type === 'connected') { clearTimeout(this.timer); resolve(); }
        if (frame.type === 'refused') { clearTimeout(this.timer); reject(new Error(`Gateway refused TCP: ${frame.reason}`)); this.destroy(); }
        if (frame.type === 'data' && frame.fromGateway) {
          this.push(Buffer.from(frame.data));
          client.fromMachine([encode.ack(2, frame.data.length, false)]);
        }
        if (frame.type === 'shutdown' || frame.type === 'close') this.push(null);
      };
      listeners.add(this.accept);
      client.fromMachine([encode.connect(2, ip, 443)]);
    });
  }
  _read() {}
  _write(chunk, encoding, done) {
    for (let at = 0; at < chunk.length; at += MAX_DATA) client.fromMachine([encode.data(2, chunk.subarray(at, at + MAX_DATA), false)]);
    done();
  }
  _final(done) { client.fromMachine([encode.shutdown(2, false)]); done(); }
  _destroy(error, done) {
    clearTimeout(this.timer);
    listeners.delete(this.accept);
    client.fromMachine([encode.close(2, true, false)]);
    done(error);
  }
}

async function checkHttps(ip) {
  const transport = new GatewayStream(ip);
  await transport.connected;
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ socket: transport, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => finish(new Error('Gateway HTTPS request timed out')), 20_000);
    let received = '';
    let finished = false;
    function finish(error, result) {
      if (finished) return;
      finished = true; clearTimeout(timer); socket.destroy(); transport.destroy();
      if (error) reject(error); else resolve(result);
    }
    socket.on('error', (error) => finish(error));
    socket.on('secureConnect', () => socket.write(`GET /robots.txt HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: RobloxOnline-network-check\r\nConnection: close\r\n\r\n`));
    socket.on('data', (bytes) => {
      received += bytes.toString('latin1');
      if (received.length > 65536) return finish(new Error('HTTPS response headers exceed 64 KiB'));
      if (!received.includes('\r\n\r\n')) return;
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(received);
      if (!status) return finish(new Error('Invalid HTTPS response'));
      finish(null, { hostname: host, status: Number(status[1]), certificateVerified: socket.authorized });
    });
    socket.on('end', () => { if (!finished) finish(new Error('HTTPS ended before response headers')); });
  });
}

try {
  const addresses = await resolveHost();
  const https = await checkHttps(addresses[0]);
  if (!https.certificateVerified) throw new Error('HTTPS certificate was not verified');
  console.log(JSON.stringify({ scope: 'host-through-gateway', hostTimeIso: new Date().toISOString(), guestClockVerified: false, androidHttpsVerified: false, gateway: endpoint, origin, dns: { hostname: host, addresses }, https, udpAvailable: client.status().udp, gameJoinVerified: false }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { client.close(); }
