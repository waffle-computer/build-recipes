# GNU sed

Run GNU sed 4.9 as `/usr/bin/sed` or `/bin/sed`. This package requires copyleft opt-in.

```sh
sed -i.bak 's/old/new/g' one.txt two.txt
```

This writes the originals to `one.txt.bak` and `two.txt.bak`. In-place editing replaces the named file. Use `--follow-symlinks` to edit a link's target.

If a write fails, sed keeps the original and removes its temporary file. A signal also leaves the original as it was, but the temporary `sedXXXXXX` stays beside it, as on Linux.

The `e` command and the `s///e` flag run shell code. They need a shell at `/bin/sh`. Use `--sandbox` to reject scripts that use `e`, `r` or `w`.

The [recipe](scripts/build-sed.ts) builds the [unmodified release](sources.lock.json) with its bundled regular expression engine and multibyte character support. It omits translated messages, ACLs and SELinux. The recipe stays on 4.9 because a failed write in 4.10 prints a wrong item count on wasm32, where the count has 32 bits and its format expects 64.

The cross build uses the C library for line reads, renames and the other operations that passed the configure tests on Waffle. Gnulib still checks allocation sizes against `PTRDIFF_MAX`, saves `errno` across `free` and protects locale queries. The configure tests could not establish those guarantees for this target.

```sh
bun scripts/build-family.ts sed
bun run --cwd packages/sed test:wasi
```
