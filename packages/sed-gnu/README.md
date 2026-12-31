# GNU sed

Run GNU sed 4.10 as `/usr/bin/sed-gnu` or `/bin/sed-gnu`. The existing `sed` command stays in place.

```sh
sed-gnu -i.bak 's/old/new/g' one.txt two.txt
```

This writes the originals to `one.txt.bak` and `two.txt.bak`. In-place editing replaces the named file. Use `--follow-symlinks` to edit a link's target.

The `e` command runs shell code and needs `/bin/sh`. Use `--sandbox` to reject scripts that use `e`, `r` or `w`.

The [recipe](scripts/build-sed-gnu.ts) builds the [unmodified release](sources.lock.json) with its bundled regular expression engine and multibyte character support. It omits translated messages, ACLs, extended attributes, SELinux and Smack.

```sh
bun scripts/build-family.ts sed-gnu
bun run --cwd packages/sed-gnu test:wasi
```
