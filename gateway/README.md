# Local networking gateway

The Android VM runs in the browser. This local Node service carries its
TCP, DNS and UDP traffic to the network.

From this directory, run:

```sh
npm ci --omit=dev --ignore-scripts
npm start
```

The launcher listens only on `127.0.0.1:8787`. It generates a new session
signing secret on every start and never prints or saves that secret.
Its default allowed page origins are `http://127.0.0.1:8080`,
`http://localhost:8080`, and `https://kkyian.github.io`.

With the website preview running, open
<http://127.0.0.1:8080/?gateway=http://127.0.0.1:8787>.
Use an HTTP or HTTPS page; opening `index.html` as a `file:` URL does not
provide the required page origin. Chrome may request local-network access
when the public GitHub Pages site connects to this loopback service.

The local launcher permits 64 concurrent TCP connections per session,
shared across its lanes. A local Android app-start test exhausted the
previous shared cap of 32. `LIMIT_CONNS` overrides this local default;
the per-lane cap and the generic ledger default remain 32.

## UDP destinations

The local launcher defaults to four Roblox-owned AS22697 IPv4 prefixes
verified from RIPEstat on November 28, 2026. The selected ranges and source
responses are in `provenance/`. UDP ports default to
`3478,49152-65535`. Port 3478 admits traffic observed at Roblox-owned
destinations during a local join test. Roblox documents the high range for
client ports; it does not guarantee every remote game-server port. These
ports apply only within the existing Roblox-owned address ranges; other
addresses, including shared cloud networks, remain blocked. Some game
endpoints may need a deliberately updated destination policy before they
can connect.

`UDP_ALLOW_CIDRS` and `UDP_ALLOW_PORTS` override those lists. An empty list
disables UDP. The core gateway always rejects private, reserved,
multicast and broadcast addresses, including addresses covered by a
configured CIDR. TCP remains restricted to public IPv4 destinations on
ports 80 and 443.

`LIMIT_UDP_FLOWS`, `LIMIT_UDP_RATE`, and `LIMIT_UDP_BURST` set session flow
and datagram limits. UDP also shares the session byte budget with TCP.
The local launcher defaults to 16 UDP flows, 1024 datagrams/second and a
2048-datagram burst, shared by both directions. This accommodates observed
join traffic that exceeded the previous local 128/256 packet budget.
The generic gateway ledger defaults are unchanged.
Its shared defaults are 8 MiB/second, a 16 MiB burst,
and 2 GiB total per session, configurable through `LIMIT_RATE`,
`LIMIT_BURST` and `LIMIT_BYTES`.
Datagrams are limited to 1472 bytes; pending queues, WebSocket buffers,
idle flows and total UDP sockets are bounded.

Temporary packet-rate or pending-send queue pressure drops the excess
datagram and preserves an admitted UDP flow. Later packets can use the same
socket after the budget refills or the queue drains. These drops do not send
a destination-refusal message. Policy refusals, exhausted session budgets,
the kill switch and actual socket failures retain their existing behavior.

The gateway's `/health` endpoint reports its enabled state and UDP
capability. A connected relay does not establish that Roblox accepted a
game join. The APK and device-verification behavior are unchanged.

## Local UDP policy diagnostics

Destination logging is off by default. To investigate a failed local join,
start the gateway with `UDP_REFUSAL_DIAGNOSTICS=1`. This flag is honored
only when the Node gateway binds to `127.0.0.1` or `::1`.

The diagnostic emits at most 32 distinct public destination IP, port and
reason tuples per gateway start. Reasons distinguish policy refusals from
flow, queue, datagram-size and rate limits, socket failures and idle expiry.
Flow diagnostics use only metadata from policy-approved destinations.
Duplicates and private or reserved addresses are omitted. It never logs
datagrams, account details, session IDs or tokens. The existing aggregate
counters remain available without this flag. Diagnostics do not change
which traffic is allowed or any network limits.

When using the detached local test services, these entries appear only
in the local gateway log. Restarting a gateway interrupts current network
flows, so enable the flag before retrying a join.

## Tests

`npm test` runs the original TCP/DNS tests plus UDP protocol, policy,
limits, real WebSocket/datagram round-trip, peer filtering and cleanup
tests. Test factories map approved synthetic public addresses to
loopback echo servers after policy checks; production policy has no
private-address exception.

The source derives from Vetro under the license in `../LICENSE.md`.
