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
