# Codex

[Codex](https://github.com/openai/codex) 0.180.0 is OpenAI's coding agent for the terminal. This recipe builds the whole `codex` program for Waffle from pinned source: the terminal UI, `codex exec` and `codex resume`.

**It is tested against a fake model service only.** Nobody has signed in to a real one with this build yet.

This recipe is outside the set of programs that CI publishes.

## Build

Run `bun install --frozen-lockfile` at the repository root. Put the Linux x86-64 `wasm-opt` from [Binaryen 133](https://github.com/WebAssembly/binaryen/releases/tag/version_133) on `PATH` or set `WASM_OPT` to its path. The build checks it against the SDK's pinned hash. From `packages/codex`, install the Rust SDK bundled with `@waffle-os/runtime` 0.0.215 and pass its root to the build.

```sh
sdk=$(bun -e 'import { installRustSdk } from "@waffle-os/runtime/tooling"; console.log((await installRustSdk({ directory: ".build/sdk" })).root)')
node scripts/build.ts --sdk "$sdk"
```

The build writes both programs to `.build` and keeps a `.named.wasm` copy of each for profiles and crash reports. Pass `--helper-only` to build just the script helper without `wasm-opt`.

Install both programs in the same guest directory and copy the [settings](config) to `/etc/codex`.

| File                                                         | In the guest                      |
| ------------------------------------------------------------ | --------------------------------- |
| `.build/codex.wasm`                                          | `/usr/bin/codex`                  |
| `.build/codex-code-mode-host.wasm`                           | `/usr/bin/codex-code-mode-host`   |
| [`config/config.toml`](config/config.toml)                   | `/etc/codex/config.toml`          |
| [`config/rules/harmless.rules`](config/rules/harmless.rules) | `/etc/codex/rules/harmless.rules` |

Without the settings Codex shows a sandbox that it doesn't have, asks also before it lists a folder, and keeps logins to MCP servers in memory only.

Prepare each program before you put it on a server, with `withPinnedProgramPreparation` from [`tools/wafflify-cli.ts`](../../tools/wafflify-cli.ts), and give its receipt to the page. Otherwise every page prepares it itself at the first start. In WebKit on a Mac that took 3.4 to 4.1 GB of memory, against 1.4 GB with the prepared program, and about twice as long. Safari on an iPhone ended such a page.

The build passes only a few variables of the host on, and sets the commit that Codex shows to the pinned one. It needs Linux, Perl, Make and about 12 GB of memory for the largest crate. By default Cargo compiles the next large crate beside it, and then 15 GB were not enough. `CARGO_BUILD_JOBS=1` prevents that, but it also leaves one thread for the last step, which puts the whole program together. That step then takes over 30 minutes, and the SDK stops it. What has compiled stays in the target folder, so run the build again without the variable.

`bun run test:source` downloads the sources, checks them against their pins, applies the patches and checks function folding with the pinned `wasm-opt`. Run `bun run test:rust --sdk "$sdk"` to test the Waffle pool limits and independent threads with the native Rust toolchain.

Build the [dash shell](../dash) with `bun run --cwd ../dash build` before running `bun run test:wasi`. The tests check the tools offered to every bundled model and two entries from the fake service. They run shell and patch calls in scripts for `gpt-6.3-astra` and `gpt-6-sol`, stop a loop, then read a value saved by an earlier script. They also check the fallback without a helper and approval prompts after resuming a task in the terminal UI.

To test a prepared CLI, set `CODEX_PREPARED_WASM` to its path. The receipt goes beside it with `.json` appended to the file name.

## What is changed

[The source lock](sources.lock.json) names every patch with its reason.

- [`commands.patch`](patches/commands.patch) starts shell commands with `posix_spawn`. Upstream forks first, and a fork copies the whole memory of the program on Waffle.
- [`ask-first.patch`](patches/ask-first.patch) makes the terminal UI ask before each command, because Codex has no sandbox for Waffle. The core decides that, and not the saved task. So it also holds for a task that `codex exec` began, and after a change to a model that would bring its own approval settings. Input to a program that is already running needs a yes too. A review can't pass questions on. So where you would be asked, it gets only the commands that a rule allows.
- [`quickjs.patch`](patches/quickjs.patch) runs scripts in [QuickJS-NG](https://github.com/quickjs-ng/quickjs) through [rquickjs](https://github.com/DelSkayn/rquickjs). Codex and the helper use the upstream gRPC protocol over pipes.
- [`direct-tools.patch`](patches/direct-tools.patch) supplies ordinary tools and a notice when Codex cannot find the helper. Set `features.code_mode_host.disable_in_process_fallback = true` to refuse this fallback.
- [`compile.patch`](patches/compile.patch) defines the exit code that the Unix process hardening code needs on Waffle.
- [`stacks.patch`](patches/stacks.patch) gives threads 8 MiB of stack where pointers have 32 bits, and not 16. Most of a stack is pointers and lengths, so the calls go about as deep as elsewhere. With 16 MiB each, about 40 threads and a login took the whole 1 GiB before the first message, and Codex ended.
- [`threads.patch`](patches/threads.patch) limits the Waffle runtime to two Tokio workers and eight blocking threads. Each WebKit thread gets its own copy of the program's function table. Reusing the pool between turns saves those copies. OAuth listeners and history producers that wait for consumers run on separate threads. Recap reads use at most four slots. Tokio waits for MCP cleanup, plugin installation and marketplace changes at shutdown.
- [`lockfile.patch`](patches/lockfile.patch) selects the crate versions that the Rust SDK ports to Waffle.
- The patches in [`patches/crates`](patches/crates) mostly add Waffle to lists of systems that a crate knows. Without them, several crates take Waffle for a browser. Some of those compile and then do nothing: Codex found no home folder, for example. Others end the program when they ask the browser for something, such as the date. The build refuses a program that still has such a call. After an update, search the new crates for `target_arch = "wasm32"` and `target_family = "wasm"`.

Cargo builds the CLI and the helper separately so their features and optimization settings stay independent. The CLI uses `opt-level = "z"`. After linking, `wasm-opt` combines identical functions, inlines small functions with one caller, and combines any further duplicates. The [source lock](sources.lock.json) records the optimizer, its checksums and both invocations. Functions that merge share one name in profiles and crash reports, even when they have separate exports. The helper keeps Cargo's default release optimizations.

After linking, the build raises the CLI's memory to 1 GiB. It begins with 272 MiB, because the runtime gives a program more than 256 MiB only if it begins with more. About 254 MiB of that stay unused, because malloc uses only the memory that the program had when it was linked, and what it asks for later. The SDK lets no program choose that size.

SQLite gets one option. For WASI it locks a database with a folder beside it, and that folder can stay behind when Codex ends. The build chooses the locks of `fcntl`, which end with the process.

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
