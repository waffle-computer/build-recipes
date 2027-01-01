# findutils

GNU `find` and `xargs` 4.11.0 for Waffle, unmodified. They are installed in `/usr/bin` and `/bin`.

`locate`, `updatedb` and translated messages are not included.

## Differences from Linux

- Waffle has no list of mounted file systems, so `-fstype` and `-printf %F` fail with "Cannot read mounted file system list".
- In a UTF-8 locale, which is the default, `?` and `[!a]` don't match a byte that is no valid UTF-8, and neither does that byte written in the pattern. `*` does. Set `LC_ALL=C` to match such names byte by byte.
- Inside brackets, patterns such as those of `-name` and `-path` know no `[=a=]` and no `[.a.]`, so `[[=a=]]` and `[[.a.]]` match nothing. A backslash there stands for itself: `[\]]` matches the two characters `\]`, not `]`. Write `[]]` instead.
- With `-iname` and `-ipath`, `[[:upper:]]` and `[[:lower:]]` match letters of both cases.
- The C library says that a command's words and environment may have 128 KiB together, where Linux allows 2 MiB. With more than about 126 KB of environment, `xargs`, `-exec` and `-execdir` start nothing and say that it is too large. `xargs` also refuses a single word of that size.

Without a command, `xargs` starts `echo` from `PATH`, as it does on Linux, so a program with that name has to be installed.

## Starting commands

Both programs start their commands with `fork`, so they need a Waffle runtime that supports it. The build prepares a copy of the code that a `fork` goes through. For `find` that is more than 128 KiB, so it is in a second file, `find.fork.wasm`, and the runtime loads it at the first `fork`. For `xargs` it fits into the program.

## Build and verify

```sh
bun scripts/build-family.ts findutils
```

The [source lock](sources.lock.json) pins the release archive. Two settings in [build-findutils.ts](scripts/build-findutils.ts) go beyond configure's own options:

- The build takes `MOUNTED_NOT_PORTED` out of the generated `config.h`. With it, Gnulib refuses to compile on a system without a list of mounted file systems.
- It compiles one Gnulib file, `getlocalename_l-unsafe.c`, with `-D__linux__`. That file asks musl for the name of a locale, and recognises musl only on Linux. Waffle's C library is musl.

[linux-cases.ts](tests/linux-cases.ts) lists commands and files, and [linux-recording.json](tests/linux-recording.json) is what the same version answered on Linux. To record again, build the archive for Linux with the script's `CONFIGURE_OPTIONS` and `gl_cv_func_working_error=no`. Error messages then begin with the program's short name, as they do on Waffle. Then run this as a user called `user`:

```sh
bun scripts/record-linux-cases.ts packages/findutils/tests/linux-cases.ts packages/findutils/tests/linux-recording.json \
  SOURCE_SHA256 find=PATH/find xargs=PATH/xargs bash=/usr/bin/bash
```
