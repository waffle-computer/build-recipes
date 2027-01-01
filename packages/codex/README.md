# Codex

[Codex](https://github.com/openai/codex) 0.180.0 is OpenAI's coding agent for the terminal. This recipe builds the whole `codex` program for Waffle from pinned source: the terminal UI, `codex exec` and `codex resume`.

**It is tested against a fake model service only.** Nobody has signed in to a real one with this build yet.

**It needs a Rust SDK that isn't released yet.** `@waffle-os/runtime` brings it from its next release on, and the C library that goes with it. Until then the package isn't in the list of families that CI builds and releases.

## Build

Install the SDK with [`installRustSdk`](https://github.com/waffle-computer/kernel/blob/main/docs/sdk/rust.md#from-the-runtime-package) and pass the `root` that it returns:

```sh
node scripts/build.ts --sdk PATH/TO/SDK
```

The program is `.build/codex.wasm`. `.build/codex.named.wasm` is the same program with the names of its functions, for profiles and crash reports. Copy the contents of [`config`](config) to `/etc/codex` in the page's Waffle, next to it:

| File                                                         | In the guest                      |
| ------------------------------------------------------------ | --------------------------------- |
| [`config/config.toml`](config/config.toml)                   | `/etc/codex/config.toml`          |
| [`config/rules/harmless.rules`](config/rules/harmless.rules) | `/etc/codex/rules/harmless.rules` |

Without these files Codex shows a sandbox that it doesn't have, asks also before it lists a folder, and keeps logins to MCP servers in memory only.

Prepare the program before you put it on a server, with `withPinnedProgramPreparation` from [`tools/wafflify-cli.ts`](../../tools/wafflify-cli.ts), and give its receipt to the page. Otherwise every page prepares it itself at the first start. In WebKit on a Mac that took 3.4 to 4.1 GB of memory, against 1.4 GB with the prepared program, and about twice as long. Safari on an iPhone ended such a page.

The build passes only a few variables of the host on, and sets the commit that Codex shows to the pinned one. It needs Linux, Perl, Make and about 12 GB of memory for the largest crate. By default Cargo compiles the next large crate beside it, and then 15 GB were not enough. `CARGO_BUILD_JOBS=1` prevents that, but it also leaves one thread for the last step, which puts the whole program together. That step then takes over 30 minutes, and the SDK stops it. What has compiled stays in the target folder, so run the build again without the variable.

`bun run test:source` downloads the sources, checks them against their pins and applies the patches.

`bun run test:wasi` runs the built program once with each model in Codex' own list, and once with a model that only the fake service knows. It fails when a model gets no tools that work here. Another test resumes a task of `codex exec` in the terminal UI, and fails when a command runs without a yes. Both need the next release of `@waffle-os/runtime` too.

## What is changed

[The source lock](sources.lock.json) names every patch with its reason.

- [`commands.patch`](patches/commands.patch) starts shell commands with `posix_spawn`. Upstream forks first, and a fork copies the whole memory of the program on Waffle.
- [`ask-first.patch`](patches/ask-first.patch) makes the terminal UI ask before each command, because Codex has no sandbox for Waffle. The core decides that, and not the saved task. So it also holds for a task that `codex exec` began, and after a change to a model that would bring its own approval settings. Input to a program that is already running needs a yes too. A review can't pass questions on. So where you would be asked, it gets only the commands that a rule allows.
- [`direct-tools.patch`](patches/direct-tools.patch) gives ordinary tools to models that would otherwise call them from a script. See [below](#models). Upstream refuses direct tools to such a model on purpose, on every system. To get that back, set `features.code_mode_host.disable_in_process_fallback = true`.
- [`compile.patch`](patches/compile.patch) lets two crates compile. What Codex does stays the same.
- [`stacks.patch`](patches/stacks.patch) gives threads 8 MiB of stack where pointers have 32 bits, and not 16. Most of a stack is pointers and lengths, so the calls go about as deep as elsewhere. With 16 MiB each, about 40 threads and a login took the whole 1 GiB before the first message, and Codex ended.
- [`lockfile.patch`](patches/lockfile.patch) selects the crate versions that the Rust SDK ports to Waffle.
- The patches in [`patches/crates`](patches/crates) mostly add Waffle to lists of systems that a crate knows. Without them, several crates take Waffle for a browser. Some of those compile and then do nothing: Codex found no home folder, for example. Others end the program when they ask the browser for something, such as the date. The build refuses a program that still has such a call. After an update, search the new crates for `target_arch = "wasm32"` and `target_family = "wasm"`.

After linking, the build raises the program's memory to 1 GiB. It begins with 272 MiB, because the runtime gives a program more than 256 MiB only if it begins with more. About 254 MiB of that stay unused, because malloc uses only the memory that the program had when it was linked, and what it asks for later. The SDK lets no program choose that size.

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

Most models of this version don't call tools one by one. They write a script that calls them, and a second program with V8, `codex-code-mode-host`, runs it. That program isn't built for Waffle, and without it upstream offers these models no tool at all.

Here they get the same tools as ordinary calls, and a note that the script tool is missing, because their instructions still mention it. How well a model works this way isn't known before somebody tries it with a real service.

Web search and image generation are [switched off](config/config.toml). OpenAI keeps the names of these two tools for its own versions, and answers a request that describes them differently with an error.
