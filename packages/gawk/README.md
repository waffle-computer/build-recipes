# GNU Awk

Run `gawk` for GNU Awk 5.4.2. The package installs `/usr/bin/gawk` and `/bin/gawk`. The separate [awk recipe](../awk/README.md) still provides One True Awk.

```sh
printf 'pears,2\napples,5\npears,1\n' | gawk --csv '{n[$1]+=$2} END {PROCINFO["sorted_in"]="@ind_str_asc"; for (k in n) print k,n[k]}'
```

Command pipes, coprocesses and `system()` need a guest shell at `/bin/sh` and the commands they run. The build omits persistent memory, loadable extensions, MPFR, translated messages and readline. The upstream `inplace.awk` script loads a compiled extension, so `-i inplace` is unavailable.

In an English UTF-8 locale, this build prints numbers without thousands separators. Case-insensitive matching treats `ẞ` and `ß` as a pair in both directions.

Build from the repository root with `bun scripts/build-family.ts gawk`. The [source lock](sources.lock.json) pins the unmodified GNU release. The [Linux cases](tests/linux-cases.ts) use the same configure options on both targets.
