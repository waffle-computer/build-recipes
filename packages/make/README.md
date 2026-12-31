# GNU make

Run `make -C project -j2` to build the default target with up to two jobs. Install [dash](../dash/README.md) for `/bin/sh` and any commands your Makefile calls. GNU make also accepts `SHELL=/bin/bash` with [bash](../bash/README.md) installed.

The [recipe](scripts/build-make.ts) builds [GNU make 4.4.1](sources.lock.json) unmodified. It uses `posix_spawn` to launch recipes. The build omits Guile and loadable objects and ships English diagnostics without translation catalogs.

Run `bun scripts/build-family.ts make` at the repository root. The package checks make on its own. Browser qualification with both make and dash adds shell recipes, recursive builds with FIFO and pipe jobservers, and interrupted builds.

## Record Linux results

Extract the pinned archive, then run `./configure --prefix=/usr --disable-dependency-tracking --without-guile --disable-load --disable-nls`, `make -C lib -j2` and `make -j2 make`. From the repository root, with `native` set to the resulting executable, run

```sh
tests=packages/make/tests
source=$(bun -p 'require("./packages/make/sources.lock.json").upstream.archiveSha256')
for set in linux shell; do
  bun scripts/record-linux-cases.ts "$tests/$set-cases.ts" "$tests/$set-recording.json" "$source" "make=$native"
done
bunx --no-install standards oxfmt "$tests"/*-recording.json
```
