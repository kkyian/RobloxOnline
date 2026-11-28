#!/usr/bin/env node
// The network gateway in Node (ADR 0048): the same protocol, policy, ledger
// and lane logic as the Cloudflare Worker, with `node:net` sockets and the
// `ws` WebSocket server, the ledger in memory. For the tests, the build VM
// and self-hosting.
//
//   TOKEN_SECRET=... ALLOWED_ORIGINS=http://127.0.0.1:8080 node relay/src/node.mjs [--port=8787] [--host=127.0.0.1]
//
// The same variables as the Worker (GATEWAY_ENABLED, ALLOWED_ORIGINS,
// TOKEN_SECRET, LANE_CONNS, LIMIT_*, DOH_URL), from the environment.
// Node can also carry UDP when UDP_ALLOW_CIDRS and UDP_ALLOW_PORTS are both
// explicit nonempty allowlists. Private/reserved addresses remain blocked.
// LIMIT_UDP_FLOWS, LIMIT_UDP_RATE and LIMIT_UDP_BURST bound each session.

import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { createSocket } from 'node:dgram';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { checkLane, configFrom, handleHttp } from './gateway.mjs';
import { Lane } from './lane.mjs';
import { Ledger, limitsFrom } from './ledger.mjs';
import { DEFAULT_DOH, dohResolver } from './dns.mjs';
import { udpPolicyFrom } from './policy.mjs';
import { udpRefusalDiagnostics } from './udp-diagnostics.mjs';

export const MAX_UDP_SOCKETS = 128;
export const MAX_WEBSOCKET_BUFFER = 512 * 1024;

/** A `node:net` socket in Cloudflare's shape: { opened, readable, writable, close, reset }. */
export function nodeSocket({ hostname, port }) {
  const sock = netConnect({ host: hostname, port, allowHalfOpen: true });
  sock.setNoDelay(true);
  sock.on('error', () => {}); // seen by the streams below; never uncaught
  const opened = new Promise((ok, no) => {
    sock.once('connect', () => ok({}));
    sock.once('error', no);
  });
  opened.catch(() => {});
  const readable = new ReadableStream(
    {
      start(c) {
        sock.on('data', (d) => {
          c.enqueue(new Uint8Array(d));
          if (c.desiredSize <= 0) sock.pause();
        });
        sock.once('end', () => c.close());
        sock.once('error', (e) => c.error(e));
      },
      pull() {
        sock.resume();
      },
      cancel() {
        sock.destroy();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
  const writable = new WritableStream({
    write: (chunk) => new Promise((ok, no) => sock.write(chunk, (e) => (e ? no(e) : ok()))),
    close: () => new Promise((ok) => sock.end(ok)),
    abort: () => sock.destroy(),
  });
  return {
    opened,
    readable,
    writable,
    close: () => sock.destroy(),
    reset: () => sock.resetAndDestroy(),
  };
}

/** A UDP socket connected to exactly one checked remote address. */
export function nodeDatagram({ hostname, port, onMessage, onError }) {
  const socket = createSocket('udp4');
  let closed = false;
  let connected = false;
  let resolveOpen;
  let rejectOpen;
  const opened = new Promise((ok, no) => { resolveOpen = ok; rejectOpen = no; });
  opened.catch(() => {});
  const close = () => {
    if (closed) return;
    closed = true;
    rejectOpen(new Error('UDP socket closed'));
    try { socket.close(); } catch {}
  };
  socket.on('message', (message) => {
    if (!closed && connected) onMessage(new Uint8Array(message));
  });
  socket.on('error', (error) => {
    if (closed) return;
    rejectOpen(error);
    onError(error);
    close();
  });
  try {
    socket.connect(port, hostname, () => {
      if (closed) return;
      connected = true;
      resolveOpen({});
    });
  } catch (error) {
    rejectOpen(error);
    close();
  }
  return {
    opened,
    send: (data) => new Promise((ok, no) => {
      if (closed || !connected) return no(new Error('UDP socket is not connected'));
      socket.send(data, (error) => error ? no(error) : ok());
    }),
    close,
  };
}

/**
 * Starts the gateway. Options override the environment variables:
 * { port, host, vars, connect, connectUdp, resolver, log, laneOptions }. Resolves to
 * { url, port, close(), sessions }.
 */
export async function startGateway({ port = 8787, host = '127.0.0.1', vars = process.env, connect = nodeSocket, connectUdp = nodeDatagram, resolver = null, log, laneOptions = {} } = {}) {
  const cfg = configFrom(vars);
  if (!cfg.secret) throw new Error('TOKEN_SECRET is required');
  const udpPolicy = udpPolicyFrom(vars);
  const onUdpDiagnostic = udpRefusalDiagnostics({ enabled: vars.UDP_REFUSAL_DIAGNOSTICS === '1', host, log });
  cfg.udp = typeof connectUdp === 'function' && udpPolicy.enabled;
  const limits = limitsFrom(vars);
  const dns = resolver ?? dohResolver(vars.DOH_URL || DEFAULT_DOH);
  const sessions = new Map();
  const udpSockets = new Set();
  const datagram = (options) => {
    if (udpSockets.size >= MAX_UDP_SOCKETS) throw Object.assign(new Error('UDP socket limit'), { code: 'LIMIT' });
    let wrapped;
    const socket = connectUdp({ ...options, onError: (error) => { udpSockets.delete(wrapped); options.onError(error); } });
    const close = () => { udpSockets.delete(wrapped); socket.close(); };
    wrapped = { ...socket, close };
    udpSockets.add(wrapped);
    return wrapped;
  };
  const ledgerOf = (sid) => {
    let l = sessions.get(sid);
    if (!l) {
      l = new Ledger(limits, { enabled: () => cfg.enabled });
      sessions.set(sid, l);
    }
    return l;
  };
  const toRequest = (req, body) =>
    new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, {
      method: req.method,
      headers: Object.entries(req.headers).filter(([, v]) => typeof v === 'string'),
      body: body && req.method !== 'GET' && req.method !== 'HEAD' ? body : undefined,
    });

  const server = createServer(async (req, res) => {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 4096) return res.writeHead(413).end();
      chunks.push(c);
    }
    const r = await handleHttp(toRequest(req, Buffer.concat(chunks)), cfg, { lanes: limits.lanes });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', async (req, sock, head) => {
    const refuse = (status, why) => {
      sock.end(`HTTP/1.1 ${status} ${why}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    const lane = await checkLane(toRequest(req), cfg, { lanes: limits.lanes });
    if (lane.error) return refuse(lane.status, lane.error);
    const ledger = ledgerOf(lane.sid);
    const open = ledger.openLane(lane.lane);
    if (!open.ok) return refuse(open.reason === 'disabled' ? 503 : open.reason === 'lane-in-use' ? 409 : 429, open.reason);
    wss.handleUpgrade(req, sock, head, (ws) => {
      const l = new Lane({
        send: (d) => {
          if (ws.bufferedAmount > MAX_WEBSOCKET_BUFFER) throw new Error('WebSocket buffer limit');
          ws.send(d);
        },
        close: (code, reason) => ws.close(code, reason),
        connect,
        connectUdp: cfg.udp ? datagram : null,
        udpPolicy,
        onUdpDiagnostic,
        resolver: dns,
        ledger,
        lane: lane.lane,
        laneConns: cfg.laneConns,
        limits,
        platform: 'node',
        ...(log ? { log } : {}),
        ...laneOptions,
      });
      ws.on('message', (data, binary) => l.onMessage(binary ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data.toString()));
      ws.on('close', () => l.onClose());
      ws.on('error', () => l.onClose());
      l.start();
    });
  });
  await new Promise((ok, no) => {
    server.once('error', no);
    server.listen(port, host, () => { server.off('error', no); ok(); });
  });
  const actual = server.address().port;
  return {
    url: `http://${host}:${actual}`,
    port: actual,
    sessions,
    udpSockets,
    cfg,
    close: () =>
      new Promise((ok) => {
        for (const socket of [...udpSockets]) socket.close();
        for (const ws of wss.clients) ws.terminate();
        server.close(() => ok());
        server.closeAllConnections?.();
      }),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
  const g = await startGateway({ port: Number(arg('port', 8787)), host: arg('host', '127.0.0.1') });
  console.error(`vetro gateway: ${g.url} (origins: ${g.cfg.origins.join(', ') || 'none'}, enabled: ${g.cfg.enabled})`);
}
