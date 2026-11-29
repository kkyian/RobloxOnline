# RobloxOnline

A static website that runs an ARM64 Android 15 system in a browser using
Vetro and WebAssembly. Android executes on the visitor's computer. There
is no remote Android instance, video streaming service, or installation of
a native emulator on the visitor's computer.

## Run it

Open the published page in current desktop Chrome or Edge and enter the site
password. Choose **Start Android**. Use a computer with at least 8 GB of RAM and several GB
of free browser storage. The first launch downloads a large system image;
later launches resume from the snapshot stored in OPFS.

The password screen also covers the direct `app/` page and remembers an
unlock for the current browser tab's session. It is a cosmetic client-side
gate, not access control: the static files are public and the check can be
bypassed. Only the password's SHA-256 hash is stored in the source.

If browser storage keeps disappearing, add `temporary=1` to the page URL.
This restores the prepared image in RAM without OPFS. Closing or reloading
loses the Android session, and each new session downloads the image again.
Save state is disabled in this mode.

The prepared Android image has Roblox preinstalled as `com.roblox.client`, version
`2.748.1527`. Its original APK signatures were checked with Android's
`apksigner` against the certificate fingerprints published by Roblox at
<https://www.roblox.com/.well-known/assetlinks.json>.

APK SHA-256:

```text
6674ca356ed366c3b30f03112c859422e22cb436c850a48a04b6598f35fad786
```

## Test with networking

Android executes in the browser. A separate gateway forwards its network
traffic because web pages cannot open arbitrary TCP or UDP sockets.

On the computer running the test:

```sh
npm ci --prefix gateway --omit=dev
node gateway/start-local.mjs
```

In another terminal, start the website:

```sh
node scripts/serve.mjs
```

Open <http://127.0.0.1:8080/?gateway=http://127.0.0.1:8787> and choose
**Start Android**, then **Open Roblox**. The gateway listens only on this
computer. It provides TCP, DNS and UDP; its default UDP destinations are
Roblox-owned IPv4 networks and ports 3478 and 49152–65535. The local packet
budget supports 1024 datagrams/second with a 2048-datagram burst across both
directions; flow, byte and private-address limits still apply. Defaults may not
cover every game endpoint. See [gateway setup](gateway/README.md) for
configuration and limits.

Android’s clock is synchronized with the computer before Roblox opens and
while Android runs. Restored snapshots can otherwise retain an old date,
which prevents HTTPS certificate checks from succeeding.

Temporary UDP refusals now retry fresh guest traffic with a bounded delay
after a gateway interruption. Destination-policy refusals remain blocked.

Network capture and analysis run while Android's **Tools** panel is open.
Closing it stops that background work and keeps the captured data available.

`node scripts/check-network.mjs` checks DNS and certificate-verified HTTPS
from the host through the running gateway; it does not test Android’s clock
or Android HTTPS. The automated UDP tests use a real local echo
server through the same WebSocket transport. A successful connection check
does not establish that a Roblox game will accept the emulated device.

For the public Pages frontend, set the `gateway` query parameter to an
HTTPS gateway URL. GitHub Pages hosts the frontend;
the gateway needs a network-capable server. `?net=offline` disables it.

## Current limitations

The November 29 net5 browser test joined an experience through the account's
owned-place link and kept bidirectional game traffic active for over three
minutes. The world loads, but lighting renders incorrectly and character
movement was not verified. See the [join record](assets/provenance/browser-game-join-verification.json).

The net7 test reached a world with bidirectional game traffic, but rendering
was still incorrect and the attempt disconnected with error 277 before
character movement was verified. See the [attempt record](assets/provenance/uniform-block-binding-verification.json).

The net8 release enabled supported compressed texture formats
before allocating graphics resources. All 111 JavaScript tests and a real
Chromium compressed-texture draw pass. A warm game retry is pending. See
the [current verification record](assets/provenance/compressed-texture-verification.json).

Roblox gameplay is not fully verified. The official client can reject emulators
or devices that fail integrity checks. Preinstalling the app does not remove
those checks. No client patches or bypasses are included.

The November 28 browser test reached Crossroads' transport handshake and server
acceptance, then disconnected with error 256. A second game failed with error 279.
The client also reported Play Integrity unavailable; its role in the disconnect
has not been established. See the [join test record](assets/provenance/game-join-verification.json).

The site and `build-info.json` report installation, networking and gameplay separately.
The existence of a published page is not evidence of a playable game.

## Static hosting

The main repository contains the page, JavaScript runtime and WebAssembly
module. The OS and app bytes are compressed and divided into small,
content-addressed files served by companion GitHub Pages repositories.
`assets/asset-index.json` records their URLs and SHA-256 hashes.

`app/asset-fetch.mjs` reconstructs the byte ranges requested by Android
directly in a Web Worker. Hashes are checked before bytes enter the emulator.
The disk layout and snapshot format are unchanged from Vetro.

GitHub Actions publishes the static site on pushes to `main`.

## Local development

With the published companion asset sites available:

```sh
node scripts/serve.mjs
```

Open <http://127.0.0.1:8080/>. With a local asset pack made by the packaging
script, set `BROWSER_ANDROID_ASSET_ROOT` to its staging directory before
starting the server. The development server serves those local chunks in
place of their published URLs. It executes no Android code.

For a fresh prepared image, `app/?prepare=1` exposes build-time controls to
save and export the Android snapshot and metadata after the included app
has been installed. Never prepare a public snapshot from a machine signed
into a personal account.

## Sources and licenses

This project uses Vetro source commit
`ce9f7a8f1c303ef9d4ab98e4678994559791b1d9`, with the UDP relay and graphics uniform-block patches
in [runtime-patches](runtime-patches/README.md). The CPU emulation code is
unchanged; the Rust network stack and browser gateway include UDP support.
See [THIRD_PARTY.md](THIRD_PARTY.md), [NOTICE](NOTICE), and
[LICENSE.md](LICENSE.md).
