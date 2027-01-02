# Waffle diffutils

GNU diffutils 3.12 provides `diff`, `cmp`, `diff3` and `sdiff` under `/usr/bin` and `/bin`. `diff3` and `sdiff` start `diff` from the search path. The `e` commands of `sdiff -o` run the program in `EDITOR` through `/bin/sh`.

The build downloads only the checksum-verified GNU release archive. The source builds unmodified. For pagination, install a shell at `/bin/sh` and put `pr` on its search path.

```sh
bun scripts/build-family.ts diffutils
bun run --cwd packages/diffutils test
bun run --cwd packages/diffutils test:wasi
```

See [compatibility](docs/compatibility.md), [provenance](docs/provenance.md), and [the source lock](sources.lock.json).
