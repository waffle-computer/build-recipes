# Waffle diffutils

GNU diffutils 3.12 provides `diff`, `cmp`, `diff3` and `sdiff` under `/usr/bin` and `/bin`. To merge files with `diff3 -m` or `sdiff -o`, install `diff` on the search path and provide `/bin/sh`. Set `EDITOR` for the interactive `e` command.

The build downloads only the checksum-verified GNU release archive. The source builds unmodified. For pagination, install a shell at `/bin/sh` and put `pr` on its search path.

```sh
bun scripts/build-family.ts diffutils
bun run --cwd packages/diffutils test
bun run --cwd packages/diffutils test:wasi
```

See [compatibility](docs/compatibility.md), [provenance](docs/provenance.md), and [the source lock](sources.lock.json).
