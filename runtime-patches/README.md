# Vetro runtime patches

The current core includes the UDP relay, uniform-block reflection,
transient UDP recovery, framebuffer replay and uniform-block binding
patches below. Apply them in the order shown to the same upstream commit.

## UDP relay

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
git apply ../RobloxOnline/runtime-patches/vetro-uniform-blocks.patch
git apply ../RobloxOnline/runtime-patches/vetro-udp-recovery.patch
git apply ../RobloxOnline/runtime-patches/vetro-framebuffer-replay.patch
git apply ../RobloxOnline/runtime-patches/vetro-uniform-block-binding.patch
cargo +nightly-2026-09-15 test --locked -p vetro-net
cargo +nightly-2026-09-15 test --locked -p vetro-gfxstream
cargo +nightly-2026-09-15 build --locked --release --target wasm32-unknown-unknown -p vetro-wasm
```

Use the pinned Rust toolchain `nightly-2026-09-15`, with the
`wasm32-unknown-unknown` target installed. The tested compiler reports
`rustc 1.100.0-nightly (574ff7d98 2026-09-14)`. The build is the ordinary
single-thread WASM build; it needs no extra target features or `wasm-opt`.
The output is `target/wasm32-unknown-unknown/release/vetro_wasm.wasm`.

The earlier UDP-only artifact, retained as [wasm/vetro_wasm_udp.wasm](../wasm/vetro_wasm_udp.wasm),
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

## UDP patch snapshot compatibility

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

## Graphics uniform blocks

`vetro-uniform-blocks.patch` corrects `GL_UNIFORM_BLOCK_DATA_SIZE` in the
gfxstream decoder. The old calculation reserved 64 bytes per element for
every type. An array of 512 `vec4` values therefore appeared to occupy
32,768 bytes, although its std140 layout occupies 8,192 bytes. Roblox
stopped with a graphics assertion on that mismatch after networking began
working.

The new calculation uses the element type, alignment, array and matrix
stride, and struct padding. The regression calls the actual decoder query,
and the expected 8,192-byte result also matches a WebGL2 shader linked in
the browser. GPU limits remain unchanged. The layout follows the
[OpenGL ES 3.0 standard uniform block rules](https://registry.khronos.org/OpenGL/specs/es/3.0/es_spec_3.0.pdf).
The existing scanner does not retain row-major matrix qualifiers; the
helper handles its column-major representation.

This patch changes `crates/vetro-gfxstream/src/gl.rs`, `glsl.rs`, and
`tests.rs`. It adds no serialized fields and preserves the existing GPU
snapshot representation. All 20 graphics tests passed, including snapshot
restoration and the uniform-block regression.

[Graphics source and artifact digests](graphics-source-sha256.json) identify
the patch and rebuilt `wasm/vetro_wasm_gfx1.wasm` core. The original APK and
its certificate checks are unchanged.

## Transient UDP recovery

`vetro-udp-recovery.patch` fixes a refused UDP target that previously stayed
blocked while guest traffic kept its flow alive. Temporary `Unreachable`,
`Limit` and `Down` responses now allow a fresh guest datagram to retry the
same destination after 1, 2, 4, 8, 16 and at most 30 seconds of guest time.
Duplicate refusals do not postpone the deadline. A valid reply resets the
backoff. The runtime stores no datagrams for replay and sends no background
probes. Port, address, platform and resolution refusals remain blocked.

The patch adds optional `UDPR` retry state while preserving snapshot format
4 and the existing `GWAY` and `UDPG` representation. The new core reads older
snapshots. An older core cannot read a newly saved state containing `UDPR`;
such a state requires this runtime. Old saved refusals have no recorded
reason and remain blocked conservatively.

All 66 Rust network tests passed, including cooldown recovery, hard policy
refusals, bounds, legacy snapshots, retry round trips and malformed state.
JavaScript relay regressions also cover a refusal and a lost gateway lane
followed by a fresh send with the same flow ID.

[Source and artifact digests](udp-recovery-source-sha256.json) identify
`wasm/vetro_wasm_net2.wasm`. The patch was applied to fresh copies of the
previous source and every resulting file matched its recorded digest.

## Framebuffer replay

`vetro-framebuffer-replay.patch` removes attachment history when a framebuffer
is deleted and filters stale entries when rebuilding an older snapshot.
Live attachments and separate DRAW, READ and default framebuffer bindings
are preserved. It changes no serialized fields or framebuffer-zero mapping.
All 23 graphics tests passed at this stage.

[Source and artifact digests](framebuffer-replay-source-sha256.json) identify
the intermediate `wasm/vetro_wasm_gfx2.wasm` core. A clean Android factory
image was also restored with that core in Chromium.

## Uniform-block bindings

`vetro-uniform-block-binding.patch` deduplicates blocks shared by vertex and
fragment shaders. Binding commands carry the block's name so the browser
executor can resolve the linked WebGL program's actual index. Host block
ordering and declarations removed by the compiler no longer make a guest
index select the wrong host block.

The new opcode 121 is appended to the existing protocol. The older numeric
binding opcode remains available, and the new core requires the matching
browser executor in this repository. Snapshot format 4 and serialized
fields are unchanged; legacy duplicate indices are resolved through their
stored names during replay. All 26 Rust graphics tests and four executor
regressions passed. A real Chromium draw using the new executor produced
the expected green pixel with no WebGL error.

[Source and artifact digests](uniform-block-binding-source-sha256.json)
identify the current `wasm/vetro_wasm_gfx3.wasm` core. The six-file patch
includes the upstream browser executor changes. RobloxOnline also carries
its shader and texture compatibility helpers in `app/`.
