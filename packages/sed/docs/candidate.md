# Sed source candidate

`src/main.rs` calls the upstream sed entry in `third-party/uutils-sed/`. That directory holds the pinned uutils/sed source with three patches applied, plus its manifest, MIT license and provenance:

- `wasi.patch` adapts files and execution commands to WASI.
- `ampersand-delimiter.patch` ends a replacement at `&` when `&` is the delimiter, as in `s&a&b&`. Autoconf's `config.status` needs it. Upstream: [uutils/sed#698](https://github.com/uutils/sed/pull/698), still open.
- `digit-delimiter.patch` reads an escaped digit as that digit when it is the delimiter, as in `s1a1\11`. Upstream: [uutils/sed#747](https://github.com/uutils/sed/pull/747), merged after 0.3.0.

Remove a delimiter patch once the pinned revision contains its change.

`Cargo.toml` is an isolated native workspace for this candidate, materializing the frozen Bash workspace fields/profile. Cargo may re-express dependency references while pruning unrelated packages; versions, registry sources and checksums remain pinned.

Run the existing source check from the candidate root:

```sh
node --test packages/sed/scripts/test-sed-source.ts
```

The small shared test helper at `tools/source-contract-test.ts` must accompany source checks. `cargo metadata --offline --locked --manifest-path packages/sed/Cargo.toml` resolves this isolated workspace with the installed frozen Rust 1.98.1 toolchain. A bounded native unit slice is `cargo test --offline --locked --manifest-path packages/sed/Cargo.toml -p upstream-sed --lib sed::fast_regex:: -j2` on a reserved build host.

Historical build, installed-package browser test and feature/install documentation remain byte-identical under `provenance/bash/`. They require Waffle's real contracts before becoming current package commands. WASI still rejects execution commands and in-place edits; native upstream behavior differs intentionally. Native tests cannot qualify those WASI restrictions.

The package has no runtime entry, worker or installer.
