# Codex

This recipe builds [OpenAI Codex](https://github.com/openai/codex) 0.180.0 for Waffle. It produces the terminal CLI, including `codex exec` and `codex resume`, and a separate helper that runs JavaScript tools. Codex is outside the published program catalog.

**Codex has no sandbox on Waffle.** Commands can access everything in the guest. Read [how approvals work](#expect-these-differences) before running a task.

## Build

On Linux x86-64, install [the pinned tools](../../REBUILDING.md#tools), rustup, Git, Perl and patch. Set `WASI_SDK_PATH` to the root of wasi-sdk 35.0 and `WASM_OPT` to the `wasm-opt` executable from Binaryen 133. The build checks the executable against the SDK's pinned hash.

Run `bun install --frozen-lockfile` at the repository root. From `packages/codex`, install the Rust SDK bundled with `@waffle-os/runtime` 0.0.215 and pass its root to the build.

```sh
sdk=$(bun -e 'import { installRustSdk } from "@waffle-os/runtime/tooling"; console.log((await installRustSdk({ directory: ".build/sdk" })).root)')
node scripts/build.ts --sdk "$sdk"
```

The build writes both programs to `.build` and keeps a `.named.wasm` copy of each for profiles and crash reports. Pass `--helper-only` to build just the script helper without `wasm-opt`.

Cargo downloads V8 and its submodules while resolving the workspace. Allow about 4 GB in Cargo's Git cache for those sources. The Waffle helper uses QuickJS-NG.

The largest crate needs about 12 GB of memory. If Cargo runs out of memory compiling several crates at once, set `CARGO_BUILD_JOBS=1`. The final link can then exceed the SDK's 30-minute limit. Unset the variable and repeat the build to reuse the compiled crates.

## Install in a guest

Install both programs in the same guest directory and copy the [settings](config) to `/etc/codex`.

| File                                                         | In the guest                      |
| ------------------------------------------------------------ | --------------------------------- |
| `.build/codex.wasm`                                          | `/usr/bin/codex`                  |
| `.build/codex-code-mode-host.wasm`                           | `/usr/bin/codex-code-mode-host`   |
| [`config/config.toml`](config/config.toml)                   | `/etc/codex/config.toml`          |
| [`config/rules/harmless.rules`](config/rules/harmless.rules) | `/etc/codex/rules/harmless.rules` |

The settings make the access level visible, allow a few common commands without a prompt and keep MCP logins across sessions.

For a browser, prepare each program with `withPinnedProgramPreparation` from [the Wafflify tools](../../tools/wafflify-cli.ts) and pass both receipts to the runtime. Otherwise the page does that work on first use.

## Checks

Hosted CI runs the type, lint, format, source and native Rust checks. It also runs the browser module tests with Bun. The full build takes over an hour and needs about 12 GB for a single crate, so the build and the Waffle tests run separately.

- `bun run test:source` caches the 31 pinned archives in `.build/archives`, checks their sizes and hashes, and applies the patches offline. Set `WAFFLE_UPSTREAM_ARCHIVE_DIR` to use an existing archive directory without downloading anything. The tests also check the declared licenses and exercise function folding with the pinned `wasm-opt`.
- `bun run test:rust --sdk "$sdk"` tests the worker limits and independent threads. It copies the patched `async-utils` crate into a temporary workspace so Cargo can skip V8 and its submodules. It checks the resolved packages against the patched Codex lock before compiling.
- `bun run test:wasi` needs both programs and the [dash shell](../dash). Build dash first with `bun run --cwd ../dash build`. To use prepared programs, set `CODEX_PREPARED_WASM` and `CODEX_PREPARED_HOST_WASM` to the CLI and helper paths. Each receipt goes beside its program with `.json` appended to the filename.

The Waffle tests use a local model service. They check the tools offered to every bundled model and two extra models, run shell commands and edits through scripts, interrupt a loop and read a saved value afterward. They also check the fallback when the helper is missing and approvals after resuming a task. Device-code sign-in with a real account reached the prompt in a browser in a separate trial.

The [license inventory and offline check](SOURCE.md) cover both programs. The archive check resolves the dependency graphs without compiling Codex. Run `bun run check:licenses` to check the recorded licenses for each program.

## How the build works

[The source lock](sources.lock.json) names every patch with its reason.

- [`commands.patch`](patches/commands.patch) starts shell commands with `posix_spawn`. Upstream forks first, and a fork copies the whole memory of the program on Waffle.
- [`ask-first.patch`](patches/ask-first.patch) makes the terminal UI ask before each command, because Codex has no sandbox for Waffle. The same policy applies when you resume a task started by `codex exec`, change models or send input to a running program. A review cannot prompt you, so it can run only commands that a rule allows.
- [`quickjs.patch`](patches/quickjs.patch) runs scripts in [QuickJS-NG](https://github.com/quickjs-ng/quickjs) through [rquickjs](https://github.com/DelSkayn/rquickjs). Codex and the helper use the upstream gRPC protocol over pipes.
- [`direct-tools.patch`](patches/direct-tools.patch) supplies ordinary tools and a notice when Codex cannot find the helper. Set `features.code_mode_host.disable_in_process_fallback = true` to refuse this fallback.
- [`compile.patch`](patches/compile.patch) defines the exit code that the Unix process hardening code needs on Waffle.
- [`stacks.patch`](patches/stacks.patch) sets the thread stack to 8 MiB on 32-bit targets. With upstream's 16 MiB stacks, a signed-in session could exhaust the 1 GiB address space before the first message.
- [`threads.patch`](patches/threads.patch) limits the Waffle runtime to two Tokio workers and eight blocking threads. Each WebKit thread gets its own copy of the program's function table. Reusing the pool between turns saves those copies. OAuth listeners and history producers that wait for consumers run on separate threads. Recap reads use at most four slots. Tokio waits for MCP cleanup, plugin installation and marketplace changes at shutdown. A stalled download can delay shutdown. If all eight slots are busy, file operations have to wait.
- [`lockfile.patch`](patches/lockfile.patch) selects the crate versions that the Rust SDK ports to Waffle.
- The [crate patches](patches/crates) mostly add Waffle to lists of supported systems. Otherwise some crates select browser code on every Wasm target. That can leave Codex without a home directory or make it call JavaScript for the current date. The build rejects binaries that contain the wasm-bindgen failure message. After an update, search the new crates for `target_arch = "wasm32"` and `target_family = "wasm"`.

Cargo builds the CLI and the helper separately so their features and optimization settings stay independent. The CLI uses `opt-level = "z"`. After linking, `wasm-opt` combines identical functions, inlines small functions with one caller, and combines any further duplicates. The [source lock](sources.lock.json) records the optimizer, its checksums and both invocations. Functions that merge share one name in profiles and crash reports, even when they have separate exports. The helper keeps Cargo's default release optimizations.

After linking, the build sets the CLI's initial memory to 272 MiB and its maximum to 1 GiB. Waffle allows growth beyond 256 MiB only when the program starts above that threshold. The allocator cannot use the roughly 254 MiB added after linking.

SQLite uses `fcntl` locks, which the system releases when the process exits. The default WASI database lock uses a directory that can remain after a crash.

## Expect these differences

- **Codex has no sandbox here.** A command can reach everything in the page's Waffle, also with `-s read-only`. [`config.toml`](config/config.toml) therefore sets full access, which is what Codex shows then.
- **The terminal UI asks before each command and each edit.** It doesn't ask for [a few commands that only print](config/rules/harmless.rules), nor for what you have allowed for the session or saved as a rule.
  - Your own choices still count, as on other systems: Full Access in `/permissions` and `approval_policy = "never"` switch the questions off, "Approve for me" lets a model answer them, and a hook for permission requests can answer them too. A granular policy refuses what it doesn't let Codex ask. A saved task keeps such a choice.
  - A tool of an MCP server runs on that server's terms. Codex doesn't see the commands inside it, and it asks before the tool only as the settings of that server say.
- **`codex exec` never asks,** as on other systems. Its commands run without a sandbox inside Waffle. With `-s read-only` or `-s workspace-write` it refuses every command that no rule, hook or automatic reviewer of yours allows, because nothing could hold it to that. With `--remote`, the other side decides, and it refuses what it would ask a person.
- **Logins to MCP servers are stored in a file,** `~/.codex/.credentials.json`. Waffle has no system keyring. Don't set a credentials store to `keyring` or `auto`: Codex would keep that login in memory only and lose it at its end.
- **SQLite has no write-ahead log on Waffle,** so Codex waits for the disk more often than on Linux.

## Models

Fourteen of the fifteen bundled models use `exec` to run JavaScript and `wait` to collect more output or stop a script. Codex starts the helper on demand with 8 MiB of linear memory that can grow to 192 MiB. Every script gets a fresh runtime and a 2 MiB thread stack. QuickJS limits its own stack to 256 KiB and its heap to 64 MiB by default. A session can specify a different heap limit per script. Only values saved with `store` survive for later scripts in the session.

The shipped settings leave web search and image generation at their upstream defaults. If you omit the helper, set `web_search = "disabled"` and `features.image_generation = false` to avoid conflicting tool names in the fallback.

Scripts can use top-level await, timers, `eval` and `Function`. QuickJS has no `Intl` or `Temporal` here. Module imports are disabled. Scripts have no direct file or network API. They can call Codex tools, including commands that run with the permissions described above. The V8 UI plugin sandbox is unavailable.

To run the helper and runtime tests on Linux, apply the Codex patches in [lock order](sources.lock.json) except for the Waffle lockfile patch. Run this in `codex-rs`.

```sh
cargo test -p codex-code-mode-runtime -p codex-code-mode-host --no-default-features --features quickjs
```

## Browser integration

[Use the browser modules](browser/README.md) to install the two programs, mount a sign-in view or connect a terminal to the file system. Run `bun scripts/pack-browser.ts` in this directory to create a private source archive under `.build`. Supply the Wasm files and receipts separately.

Run `bun run test:browser` for the module tests. The two-terminal test uses Vite and Playwright. Set `CODEX` and `HELPER` to the prepared Wasm paths, with a matching `.json` receipt beside each file. Set `BASH_WASM` to Bash. For prepared Bash, set `BASH_RECEIPT` and keep `bash.fork.wasm` and `bash.fork-rest.wasm` beside the module. Run `bun run test:terminals` with `BROWSER_NAME=chromium` or `BROWSER_NAME=webkit`. Both the issuer and the model run in memory.
