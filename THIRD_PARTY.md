# Third-party software

The ARM64 emulator and Android browser runtime are derived from
[Vetro](https://github.com/1vcian/Vetro), source commit
`ce9f7a8f1c303ef9d4ab98e4678994559791b1d9`, by Lucian Medrihan.
See [LICENSE.md](LICENSE.md) and [NOTICE](NOTICE). Vetro is available under
PolyForm Noncommercial 1.0.0.

The original source is available in that repository. Changes here concern
the page shell, static asset transport, preparing the included app, and UDP
networking in the Rust network stack and JavaScript gateway. The CPU
emulation code is unchanged. The exact Rust patch and build instructions
are in [runtime-patches](runtime-patches/README.md).

Vetro's Android image is its AOSP 15 image
`android-15.0.0_r36-BP1A.250505.005.D1-f08b79e`. Android components keep their
original licenses. The original image manifest identifies their source build.
Kernel and image build sources: <https://github.com/1vcian/Vetro/tree/ce9f7a8f1c303ef9d4ab98e4678994559791b1d9/guest>.
Corresponding source bundles: <https://1vcian.me/Vetro/sources/>.

`app/vendor/coi-serviceworker.js` retains its original MIT license at
`app/vendor/coi-serviceworker.LICENSE`.

Roblox is a separate proprietary application by Roblox Corporation. This
independent experiment is not affiliated with Roblox Corporation or Google.
