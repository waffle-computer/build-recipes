# Waffle Build Recipes

This repository owns reproducible WASI program build recipes, guest-side Rust support crates, SPDX license closure, corresponding-source archives, and direct publishing to `https://packages.waffleos.dev`.

## Boundaries

- Consume `@waffle-os/runtime` (including `@waffle-os/runtime/tooling`) from npm and the pinned `wafflify` CLI binary from `waffle-computer/kernel` GitHub Releases. Never require a sibling `kernel` checkout or private kernel imports.
- Never emulate missing POSIX/OS syscalls in downstream patches or shims here; missing OS primitives belong in `waffle-computer/kernel` or `waffle-computer/wasi-libc`.
- Publish raw `.wasm` binaries, compressed companions, payloads, notices, corresponding-source tarballs, and `waffle-program-release/6` catalogs directly to `packages.waffleos.dev`. Do not publish npm JS program wrapper packages.

## Rules

- Work in an exclusive git worktree. Never edit, build, or test in the shared checkout.
- Keep `packages/*/dist/`, `packages/*/assets/`, `packages/*/.sources/`, and `target/` out of git.
- Every upstream source adaptation or vendored patch must be recorded in its recipe provenance/lockfile and pass SPDX license closure and offline corresponding-source verification.
- Independent recipe builds run in parallel CI jobs with exact-input caching; release publication runs directly from CI after qualification passes.
