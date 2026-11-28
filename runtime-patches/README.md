# Vetro UDP networking patch

`vetro-udp.patch` adds UDP datagram messages and bounded UDP flow state to
Vetro's existing network relay. It changes exactly these Rust files:

- `crates/vetro-net/src/relay.rs`
- `crates/vetro-net/src/uplink.rs`
- `crates/vetro-net/tests/relay.rs`

The base is [Vetro](https://github.com/1vcian/Vetro) commit
`ce9f7a8f1c303ef9d4ab98e4678994559791b1d9`. Browser and gateway changes are
included separately as source in this repository. Vetro's original notices
and [license](../LICENSE.md) remain applicable.

## Build and test

From a clean directory:

```sh
git clone https://github.com/kkyian/RobloxOnline.git
git clone https://github.com/1vcian/Vetro.git Vetro-udp
cd Vetro-udp
git checkout --detach ce9f7a8f1c303ef9d4ab98e4678994559791b1d9
git apply ../RobloxOnline/runtime-patches/vetro-udp.patch
cargo +nightly-2026-09-15 test --locked -p vetro-net
cargo +nightly-2026-09-15 build --locked --release --target wasm32-unknown-unknown -p vetro-wasm
```

Use the pinned Rust toolchain `nightly-2026-09-15`, with the
`wasm32-unknown-unknown` target installed. The tested compiler reports
`rustc 1.100.0-nightly (574ff7d98 2026-09-14)`. The build is the ordinary
single-thread WASM build; it needs no extra target features or `wasm-opt`.
The output is `target/wasm32-unknown-unknown/release/vetro_wasm.wasm`.

The tested artifact shipped as [wasm/vetro_wasm_udp.wasm](../wasm/vetro_wasm_udp.wasm)
is 3,367,724 bytes, with SHA-256:

```text
d914bb97222688400c69b8efc1de69932e1b48cec9886ab717f11ac0d6d70883
```

That digest identifies the tested binary. Build environment and source path
can affect executable bytes, so record and validate a rebuilt artifact's own
digest before publishing it.

[applied-source-sha256.json](applied-source-sha256.json) records the original
and patched SHA-256 of each file and the patch's digest. The patch was
applied to fresh copies of all three original files with `patch -p1`; every
result matched its recorded patched digest. The Rust networking suite
passed all 60 tests after formatting.

## Snapshot compatibility

The Android snapshot key depends on format, machine configuration and image
identities, rather than the WASM executable's SHA-256. This patch preserves
snapshot format 4, configuration `9a08be2d89bb31cd` and key
`1779b7baf2263ed9b05d78ae538c0480`.

The complete existing preinstalled snapshot was downloaded with every 16 MiB
chunk verified, then its full 1,370,613,432-byte SHA-256 was checked:

```text
d79f6d0ed62bf6c607b9559db0153563606a499338cd5147a54f7ffdae195dc0
```

It was restored in separate Node processes with the published core and the
patched core, using `snapshotRestoreStream` and synchronous positioned file
reads. Both restored exactly 162,568,632,304 instructions. Registers, guest
clock, display geometry, disk and relay state, and sampled RAM matched.
The patched core accepted the normal network `DOWN` and `ONLINE` inputs
after restore. [The recorded evidence](../assets/provenance/wasm-network-compatibility.json)
includes the fingerprints and timings. This verifies snapshot compatibility;
it does not establish Roblox gameplay compatibility.

The reader accepts older snapshots without the optional `UDPG` state
section. Newly saved snapshots that contain active generic UDP flow state
can include that section. Stock older cores do not understand `UDPG`, even
though the outer snapshot version remains 4. Treat those saved states as
requiring this patched core. For a rollback, use an old-compatible snapshot
instead of a newly saved UDP state. The shared preinstalled snapshot remains
unchanged and was verified with both cores.
