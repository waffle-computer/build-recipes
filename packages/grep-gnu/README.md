# GNU grep with PCRE2

Run `grep-gnu` alongside `grep`. For example, the following command prints the number after each matching key.

```sh
printf 'id=123;\n' | grep-gnu -oP 'id=\K[0-9]+(?=;)'
```

The build links the static 8-bit PCRE2 interpreter with Unicode support. It leaves out the native JIT, the wider character libraries and translated messages. Both archives in [the source lock](sources.lock.json) feed the offline build.

```sh
bun scripts/build-family.ts grep-gnu
bun run --cwd packages/grep-gnu test:wasi
```

## Command names and output

GNU grep 3.12 sends binary match notices to stderr. With `-a`, a regular expression can match across a NUL. With `-r` and one explicit file or standard input, add `-H` to print the filename. GNU grep rejects the FreeBSD options `-O`, `-p`, `-S` and `--include-dir`.

The GNU executable ignores its name when choosing a matcher. GNU ships `egrep` and `fgrep` as shell scripts that warn and run `grep -E` and `grep -F`. A conflicting mode on the command line exits with status 2. GNU does not ship `rgrep`. Use `grep-gnu -R` to follow links recursively.
