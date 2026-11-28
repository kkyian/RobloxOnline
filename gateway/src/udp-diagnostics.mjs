// Optional local diagnostics log only public destination tuples and controlled
// reasons. Input never includes a datagram, session, token, or account data.
import { addressBlocked } from './policy.mjs';

export const MAX_UDP_DIAGNOSTIC_EVENTS = 32;
const DROP_REASONS = new Set(['flow-limit', 'send-rate-limit', 'receive-rate-limit', 'send-queue-limit', 'receive-queue-limit', 'receive-size-limit', 'socket-unreachable', 'flow-idle']);

export function udpRefusalDiagnostics({ enabled = false, host, log = (event) => console.log(JSON.stringify(event)) } = {}) {
  if (enabled !== true || !['127.0.0.1', '::1'].includes(host)) return null;
  const seen = new Set();
  return ({ ip, port, reason }) => {
    const policy = reason === 'address' || reason === 'port';
    if (!policy && !DROP_REASONS.has(reason)) return;
    if (addressBlocked(ip) !== null || !Number.isInteger(port) || port < 1 || port > 65535) return;
    const key = `${ip}:${port}:${reason}`;
    if (seen.has(key) || seen.size >= MAX_UDP_DIAGNOSTIC_EVENTS) return;
    seen.add(key);
    // A failed diagnostic sink cannot affect admission or transport behavior.
    try { log({ event: policy ? 'udp-policy-refusal' : 'udp-transport-drop', ip, port, reason }); } catch {}
  };
}
