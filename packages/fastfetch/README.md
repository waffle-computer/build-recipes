# Fastfetch

Run `fastfetch` to see your guest account, OS, architecture and uptime with a round, bitten waffle drawn in 24-bit color. Fastfetch centers the four readings beside the logo in an 80-column terminal and stacks them below it at 36 columns. The command reads the OS name from `/etc/os-release` and omits that row when the file is absent. The guest supplies the other readings. Your browser's host hardware stays out of the report.

Install the program at `/usr/bin/fastfetch` and mount `fastfetch-config.tgz` at `/etc/xdg/fastfetch`. The [stock profile](config/config.jsonc) embeds the 21-by-11 half-block logo and sets the margins. Use a truecolor terminal for the original colors. Fastfetch reads `~/.config/fastfetch/config.jsonc` first. To inspect the underlying values without the logo or spacer rows, run

```sh
fastfetch --config none --format json
```

On narrow terminals the four spacer rows that center the readings stay in the output. To leave just one blank row between the waffle and the readings, use Fastfetch's structure option.

```sh
fastfetch -s title:os:kernel:uptime:custom
```

## Build and verify

From this directory, with the repository's program SDK, wasi-sdk, CMake, Ninja and Binaryen available, run

```sh
bun run prepare:package
bun run test:source
bun run test:wasi
bun run typecheck
```

The [source lock](sources.lock.json) pins Fastfetch 2.73.1 and its [WASI patch](patches/wasi.patch). CMake builds the selected modules and detectors with bundled yyjson. The patch selects the existing procfs executable lookup and identifies the compiler target in version output. Only the upstream fallback logo is built in. The stock waffle lives in the profile.

For an offline link, store the pinned tarball as `$WAFFLE_UPSTREAM_ARCHIVE_DIR/<sha256>.archive` and run `node scripts/build-fastfetch.ts --raw-only --sysroot PATH --out PATH` with the hydrated wasm32-wasip1 sysroot. To refresh the compiled file list after a source change, run `bun scripts/record-compiled-sources.ts fastfetch fastfetch:build` at the repository root and review generated header inputs and notices.
