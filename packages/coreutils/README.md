# Waffle coreutils

WASI core utilities for Waffle. Import `coreutils` and pass it to Waffle's generic program installer.

- Plain WASI guests: `cp`, `env`, `ls`, `mv`, `nl`, `rm`, `sort`, `touch`, `uniq`, isolated crates for `cat`, `mkdir`, `seq`, `tail`, `head`, `cut`, `tr`, `wc`, `echo`, `date`, `sleep`, the nine checksum utilities, plus upstream `ncurses 6.6` `clear`.
- uutils without changes: `base64`, `basename`, `comm`, `dirname`, `ln`, `nproc`, `od`, `paste`, `readlink`, `realpath`, `rmdir`, `tac`, `tee`, `truncate` ([docs/unmodified.md](docs/unmodified.md), which also lists the commands that wait for a Unix target).
- Threaded WASI guest: upstream `dd`, which reports progress from a worker thread ([docs/dd.md](docs/dd.md)).
- `which` checks for regular files with execute permission without running them.
- `env` is relocated from qualified Bash `95827ca4ef80e367bf0eef7b548b6a58683c8719`.

`programs.provisional.json` preserves the source transfer record. The runtime package owns installation, process admission and cleanup.

## Checks

```sh
bun run --cwd packages/coreutils test:native
bun run --cwd packages/coreutils prepare:package
```

Shipping artifacts require Waffle's patched wasi-libc sysroot and guest verifier.
