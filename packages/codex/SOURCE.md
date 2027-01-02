# Checking the Codex sources

## Prior art

[xan](../xan/scripts/notices.ts) keeps registry archives using [the shared Cargo tools](../../tools/offline/crate-archives.ts). [The notice reader](../../tools/program-notices.ts) uses published license files, pinned upstream files and, when neither exists, standard texts. Use those conventions here too. Codex also locks Git packages. [Cargo vendor](https://doc.rust-lang.org/cargo/commands/cargo-vendor.html) knows how to turn their workspace manifests into standalone packages. Keep those packages alongside the local registry using [source replacement](https://doc.rust-lang.org/cargo/reference/source-replacement.html).

[cargo-vendor-filterer](https://github.com/coreos/cargo-vendor-filterer/tree/4eb9bef75d2622493591020d45a859523624ed0e) filters by platform. Keep the full lock for resolution and filter only the license inventory by target. [cargo-about](https://github.com/EmbarkStudios/cargo-about) and [cargo-bundle-licenses](https://github.com/sstadick/cargo-bundle-licenses) collect Cargo licenses. The existing SPDX evaluator and notice records also cover the C libraries and the patched SDK.

## Threat model & non-goals

A source update can introduce a crate without a license entry, lose a notice, or work only because a dependency is cached. Compare each program's resolved graph and source identities with the inventory. Replay from a trusted local archive with no network, an empty Cargo home and fresh extracted sources. A matching source snapshot proves file equality only. Use a publication revision only when the archive identifies one.

This check stops before compilation. It establishes neither binary reproducibility nor permission to distribute the programs. It assumes trusted build tools and a trusted recipe. It does not run archives supplied by strangers.

## Ownership and checks

The source lock owns the upstream archives and patches. Cargo owns the two dependency graphs. The recipe records target crates before dead-code elimination, bundled native code and license evidence. The archive also retains build dependencies. The published catalog excludes both programs.

1. Hosted CI checks the inventory against the patched Cargo lock and the SDK's libc lock. The two programs' entries and `outsideGraphs` must account for every locked package. The latter lists packages neither program uses, including tests and other platforms. This catches a missing entry even if it was also removed from both program lists. Only the offline replay asks Cargo to resolve the graphs and compare features.
2. Pack the recipe, its shared tooling, SDK inputs, source archives, registry and Git packages. Extract into a new directory and check the same graphs offline. Removing a required input must fail even with a populated local cache.

Neither step changes the runtime or a performance-sensitive path.

## Run the checks

Start in `packages/codex` after [installing the build tools](README.md#build). The archive step downloads missing inputs. The verification step needs Linux network namespaces, GNU tar, gzip, xz, sha256sum, Git, patch, Bun and rustup. Install the pinned Rust toolchains before disconnecting. The SDK checks the compiler and uses its installed Rust sources. The archive also carries the matching rust-src distribution.

```sh
rustup toolchain install nightly-2026-09-15 --profile minimal --component rust-src,clippy
rustup toolchain install 1.99.1 --profile minimal --component rust-src,clippy,rustfmt
bun run test:source
bun run archive:source .build/source
bun run verify:source ".build/source/codex-source-<sha256>.tar.gz"
```

Use the filename printed by the archive step in the last command. The name includes the archive hash. Verify only archives you trust. A digest in the filename detects accidental changes but cannot authenticate the sender.

The archive includes the tracked recipe and shared tools, the locked runtime and Wafflify archives, wasi-sdk, Binaryen, the C sysroot and its sources. It also carries the 31 recipe archives, a local registry for the workspace, Rust library and SDK, and the Git dependencies Cargo resolves. That last set includes the V8 package because the upstream workspace locks it even though the Waffle target uses QuickJS-NG.

Verification unpacks into an empty directory. The repository's offline command runner disables networking. The extracted recipe applies the patches and queries the SDK's Cargo separately for each program, with its target specification, crate ports and libc override. It checks package versions, feature sets, declared license expressions, Git files and license texts. No Codex binary is needed.

## Reading the inventory

[The inventory](licenses/inventory.json) lists the target packages for each program and the additional packages needed for build scripts and procedural macros. A package can be a build dependency of one program and a target dependency of the other. Native libraries name the crate that brings them in. Rust's standard library and Waffle libc apply to both programs.

- `declaredSpdx` comes from Cargo. The SDK and native components have separate records. `sourcePath` refers to a file in that package's sources. The Codex workspace shares its top-level license. `file` refers to a copy under `licenses/`, with its URL and digest. The shared notices and standard texts live under `tools/licenses/`.
- `publicationRevision` comes from the crate's VCS metadata. A `matchesRevision` record means that the archive has no revision and its authored files match the named commit byte for byte. It lists the compared files and SHA-256 hashes. Cargo generates the normalized manifest and lock. Compare `Cargo.toml.orig` with upstream's `Cargo.toml`. For [display_container](https://github.com/facebookincubator/gazebo/commit/13efb6d415c4729178dfccc36fa9c87491f0813d), the matching commit followed publication.
- Four crates lack a full license text in both the published package and upstream history. They declare MIT or offer it as an alternative. Each record preserves the declaration or source header and uses [the standard MIT text](../../tools/licenses/standard/MIT.txt) following [the repository convention](../../tools/program-notices.ts). The standard text is unchanged. No copyright holder has been inferred.
- For `siphasher` 1.0.3 the archive includes the copyright and the choice of licenses in `COPYING`. [Upstream added the full texts later](https://github.com/jedisct1/rust-siphash/commit/07a910ae2ad302c795c7fca173e997c0eb923c40). The release and that commit have identical Rust sources. The record names both revisions.

## Release policy

`bun run check:licenses` checks the inventory against the repository's SPDX policy and prints the combined license expression for each program. The WebPKI certificate data agreement is allowed for `webpki-roots` and `webpki-root-certs` from crates.io. The check reads the crate name and source from the lock. Both crates include the agreement in `LICENSE`.

Before distribution, review the fingerprinting references in `rama-net` and the syntax and theme notices in `two-face`. The inventory retains that evidence without inferring which code survives linking. MPL-covered components also need corresponding source and the release policy's copyleft opt-in.
