# External echo

Coreutils installs the real echo guest lazily at `/usr/bin/echo` and `/bin/echo`.
Other programs find it through `PATH`. No Bash builtin or native host program supplies
its output.

The isolated `crates/echo` package calls unmodified `uu_echo` and `uucore` at
uutils/coreutils revision `07763857f6b9a547742a994b58aef0ccd036198b`, the existing
cut/tr pin. Flags, escapes, Unicode and output formatting remain upstream. The
MIT license and exact source hashes are in `provenance/echo.source.json`.

## Output errors

Rust's standard stdout suppresses EBADF, which would make a required write to a
closed stdout silently succeed. The WASI entry uses the existing `uucore::bin_inner`
post-hook and an echo-only linker observation of libc's `write` and `writev`. It records an
actual failed nonempty stdout write, preserves the original syscall result and
reports failure after upstream completes and flushes. It never reads arguments.
Zero-output `echo -n`, `echo -n ''`, and `echo -e '\c'` still succeed with fd1 closed;
newline/default output, `echo -n x`, and `echo -e 'prefix\c'` fail.

Native GNU tests cover normal/POSIX flags, escapes, empty arguments, Unicode,
control bytes and `/dev/full`. Linux native upstream echo still suppresses the
closed-fd required-write errors; this limitation is recorded separately instead
of claiming full native error parity. The WASI controls exercise the real guest.

## Build and qualification

`bun run --cwd packages/coreutils build:echo` builds and verifies only echo with
the singular WASI helper, SDK34, patched libc and 256MiB memory maximum. The normal
family build invokes echo separately before the existing build route. Historical
transfer maps, existing old program sources and frozen oracle files stay intact.
Root Cargo files changed, so old producer input digests are not unchanged. The
selected old coreutils feature tree is equivalent; old compiled bytes retain
original receipts and are not rebuilt or relabelled here.

`test:echo:wasi` runs the staged program with flags, escapes and Unicode, and checks its
six answers to a closed stdout. `test:utilities:wasi`, which every coreutils build
runs, includes both. That `xargs` starts it from `PATH` is one of findutils' recorded
Linux cases, which run in Chromium, Firefox and WebKit.
