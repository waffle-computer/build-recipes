# btop

The recipe builds unmodified btop 1.4.5 with its Linux collector for threaded Waffle Preview 1. The program installs at `/usr/bin/btop`. Run `btop` in a UTF-8 terminal and press `q` to return to the shell.

The `home-defaults` archive contains only [.config/btop/btop.conf](config/btop.conf). The OS decides whether to copy it into a fresh home. The profile shows CPU activity and per-process memory estimates in bytes. It hides aggregate memory because a runtime without a declared budget reports its entire fallback budget as available. Disk, network and CPU frequency readings need guest data the stock desktop lacks.

## Build and verify

Use the repository's pinned runtime and Wafflify CLI, wasi-sdk, CMake, Ninja and Binaryen. The paired threaded C and C++ sysroots must include the Waffle implementations of `getloadavg`, `getifaddrs` and `freeifaddrs`.

Run these commands from this package directory.

```sh
bun run prepare:package
bun run test:source
bun run test:wasi
bun run typecheck
```

For an offline source build, put the [pinned upstream archive](sources.lock.json) in `WAFFLE_UPSTREAM_ARCHIVE_DIR` under its SHA-256 digest followed by `.archive`. Run `bun run prepare:source` to check the source and notices. The offline verifier invokes `node scripts/build-btop.ts --raw-only --sysroot PATH --out PATH` with an already populated threaded sysroot and a destination Wasm filename.

The ordinary build writes the original link to `.build/btop.wasm`. The prepared program, receipt, compressed copies, size report, stock archive and notices go in `dist/`. After changing the upstream pin, run `bun scripts/record-compiled-sources.ts btop` from the repository root and review the recorded sources, generated header inputs and notices.
