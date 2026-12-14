# Waffle Build Recipes

Reproducible WebAssembly program build recipes, SPDX license closure, corresponding-source archives, and raw-binary registry publishing (`https://packages.waffleos.dev`) for [Waffle](https://github.com/waffle-computer/kernel).

## What lives here

- Upstream C and Rust WASI program build recipes (`packages/`), built against a pinned `@waffle-os/runtime` release and pinned `wafflify` CLI binary.
- Shared guest-side Rust crates (`packages/program-support`, `packages/process-consumer`).
- Program staging, artifact admission, SPDX license closure, corresponding-source archiving, and R2 registry publishing (`tools/`, `scripts/`).

## Design

- Recipes publish raw `.wasm` (plus `.wasm.gz` / `.wasm.br` companions), payloads (`python-stdlib.tgz`), notices, corresponding-source tarballs, and a `waffle-program-release/4` catalog straight to `packages.waffleos.dev`.
- No npm JavaScript program wrapper packages are published from this repository.
- Kernel primitives belong in [`waffle-computer/kernel`](https://github.com/waffle-computer/kernel) and [`waffle-computer/wasi-libc`](https://github.com/waffle-computer/wasi-libc), never downstream shims here.
