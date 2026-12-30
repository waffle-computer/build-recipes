# which

Find executable files without running them. The `coreutils` ProgramPackage exports this separate lazy guest at `/usr/bin/which` with a `/bin` alias.

```ts
import { coreutils } from "waffle-coreutils"
import { installPrograms } from "waffle/programs"

const installed = await installPrograms(runtime, [coreutils], { launcher })
// The caller owns its runtime and generic preview1 launcher.
await installed.dispose()
```

Installing the family does not fetch or start programs. The runtime owns markers, conflicts,
first-use source admission, process lifetimes and disposal. `waffle-base` includes this
family with the other everyday programs. See [installing program packages](../../../docs/guides/install-program-packages.md).

## Supported

- Search exported `PATH` entries in order. Print the first match, or every matching entry with `-a` or `--all`. Repeated PATH entries produce repeated results in all-match mode.
- An empty PATH entry means the current directory. Relative entries resolve from the process cwd. An unset PATH searches nowhere. An empty PATH searches only cwd.
- Names containing `/` bypass PATH and query that path directly.
- Print normalized absolute paths, one per line. The host walks the original path before normalization, so a non-directory component cannot disappear through `..`.
- Process every name. Return 0 when every name matches, 1 if any name is missing, and 2 for usage or host-query errors. Missing names produce no diagnostic. Waffle owns cancellation, `SIGPIPE` on a broken output pipe, and signal-derived status; other output errors return 1.

The utility follows symbolic links. It checks that the target is a regular file and that `access(X_OK)` succeeds. A match can still fail at launch, for example when it contains invalid Wasm. Shell functions, aliases and builtins have no file of their own.

## Source and verification

The current entry is [src/which.rs](../src/which.rs). Prepare this family once with
`bun run --cwd packages/coreutils prepare:package`. The root `programs:integration`
command checks the actual public family exports on Waffle after the required assets exist.
Libc resolves relative paths from the host cwd and leaves `PWD` unchanged. Env's
child request inherits the resolved launch cwd (or `-C DIR`) without rewriting `PWD`.

[The original transfer guide](../provenance/history/docs/which.md) is frozen historical
source/qualification evidence, not current installation or build instructions. Its
recordings, license identities and observations have not been rerecorded.
