# GNU grep with PCRE2

GNU grep 3.12 installs at `/usr/bin/grep` and `/bin/grep`. It links the static 8-bit PCRE2 10.50 interpreter with Unicode support and no JIT. The GPL license requires copyleft opt-in.

```sh
printf 'id=123;\n' | grep -oP 'id=\K[0-9]+(?=;)'
grep -rn --include='*.ts' --exclude-dir=node_modules 'createRuntime' src/
```

GNU's `egrep` and `fgrep` shell scripts are omitted, so use `grep -E` and `grep -F`.

Use `-r` to follow only explicit symlinks and `-R` to follow links throughout the tree. GNU grep rejects `-O`, `-p`, `-S`, `-u`, `--include-dir` and `--mmap`. With one explicit file or stdin, add `-H` to print the filename. Binary match notices go to stderr. With `-a`, regular expressions can match across NUL bytes. When no locale is set, the C library defaults to UTF-8. Set `LC_ALL=C` for byte matching. In UTF-8, basic and extended patterns with `-i` treat `ß` and `ẞ` as one letter for `-o`, `--color`, `-w` and `[^ß]`. GNU grep on glibc treats them as two.

## Build and test

```sh
bun scripts/build-family.ts grep
bun run --cwd packages/grep test:wasi
```

Both archives in [the source lock](sources.lock.json) feed the offline rebuild. The build requires PCRE2 at configure time and leaves out translated messages and the wider character libraries.
