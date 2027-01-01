# tree

Steve Baker's [tree](https://github.com/Old-Man-Programmer/tree) 2.3.2, unmodified, as `/usr/bin/tree` and `/bin/tree`. It draws a folder as a tree, and also writes JSON, XML and HTML.

```sh
tree -L 2 --gitignore
tree -J src
```

tree draws lines with Unicode characters in a UTF-8 locale and with ASCII otherwise. On a terminal it takes its colors from `LS_COLORS`.

Upstream offers `--acl`, `--selinux` and JSON on descriptor 3 (`STDDATA_FD`) on Linux alone, so this build answers `Invalid argument` to the first two. Names sort by their bytes in every locale, because the C library has no collation tables. The C library also takes every locale name it doesn't know for a UTF-8 locale, so `LC_ALL=no_SUCH.locale` draws Unicode lines where glibc falls back to ASCII. Files of the running user show the name `user`; other owners show their number, because the C library doesn't read `/etc/passwd` or `/etc/group`.

## Build and test

```sh
bun scripts/build-family.ts tree
```

One Clang call compiles all C files of the [pinned archive](sources.lock.json). `tests/linux-recording.json` holds what the same version answers on Linux. After changing `tests/linux-cases.ts` or the version, record it again from the repository root:

```sh
bun run --cwd packages/tree build:native
bun scripts/record-linux-cases.ts packages/tree/tests/linux-cases.ts packages/tree/tests/linux-recording.json ARCHIVE_SHA256 tree=packages/tree/.build/native/tree
```

After a new version, also run `bun scripts/record-compiled-sources.ts tree tree:build`.
