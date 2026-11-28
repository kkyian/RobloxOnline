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

## UDP destinations

The local launcher defaults to four Roblox-owned AS22697 IPv4 prefixes
verified from RIPEstat on November 28, 2026. The selected ranges and source
responses are in `provenance/`. UDP ports initially default to
`49152-65535`. Roblox documents that range for client ports; it does not
guarantee every remote game-server port. Some game endpoints may therefore
need a deliberately updated destination policy before they can connect.

`UDP_ALLOW_CIDRS` and `UDP_ALLOW_PORTS` override those lists. An empty list
disables UDP. The core gateway always rejects private, reserved,
multicast and broadcast addresses, including addresses covered by a
configured CIDR. TCP remains restricted to public IPv4 destinations on
ports 80 and 443.

`LIMIT_UDP_FLOWS`, `LIMIT_UDP_RATE`, and `LIMIT_UDP_BURST` set session flow
and datagram limits. UDP also shares the session byte budget with TCP.
The local launcher defaults to 16 UDP flows, 128 datagrams/second and a
256-datagram burst. Its shared defaults are 8 MiB/second, a 16 MiB burst,
and 2 GiB total per session, configurable through `LIMIT_RATE`,
`LIMIT_BURST` and `LIMIT_BYTES`.
Datagrams are limited to 1472 bytes; pending queues, WebSocket buffers,
idle flows and total UDP sockets are bounded.

The gateway's `/health` endpoint reports its enabled state and UDP
capability. A connected relay does not establish that Roblox accepted a
game join. The APK and device-verification behavior are unchanged.

## Tests

`npm test` runs the original TCP/DNS tests plus UDP protocol, policy,
limits, real WebSocket/datagram round-trip, peer filtering and cleanup
tests. Test factories map approved synthetic public addresses to
loopback echo servers after policy checks; production policy has no
private-address exception.

The source derives from Vetro under the license in `../LICENSE.md`.
