# GNU make

Run `make -C project -j2` to build the default target with up to two jobs. Install [dash](../dash/README.md) for `/bin/sh` and any commands your Makefile calls. GNU make also accepts `SHELL=/bin/bash` with [bash](../bash/README.md) installed.

The [recipe](scripts/build-make.ts) builds [GNU make 4.4.1](sources.lock.json) unmodified. It uses `posix_spawn` to launch recipes. The build omits Guile and loadable objects and ships English diagnostics without translation catalogs.

Run `bun scripts/build-family.ts make` at the repository root. The package checks make on its own. Browser qualification with both make and dash adds shell recipes, recursive builds with FIFO and pipe jobservers, and interrupted builds.

## Differences from Linux

`$(wildcard name)` leaves out a link whose target is missing, and glibc's make returns it. Upstream builds its own glob wherever the C library doesn't have GNU's, and a Linux make built with that glob leaves the link out too. A pattern such as `$(wildcard na*)` returns the link on both.

When Ctrl-C or another signal comes from outside to its whole process group, make usually prints `wait: No child process` and exits with status 2 instead of ending by the signal. Finished intermediate files then stay, and a shell script that called make goes on. On Linux this happens only now and then. Unfinished targets are deleted on both.

## Run upstream's tests

`bun run --cwd packages/make test:upstream BUNDLES_DIR` runs the tests of GNU make that its Perl driver has for features, functions, options, targets, variables and the rest. The driver runs on Linux and each `make` runs on Waffle, with the bundles of make, dash and coreutils from `BUNDLES_DIR`. Between 1,389 and 1,397 of 1,422 checks pass. [The report](tests/upstream/report.ts) lists 25 expected failures and rejects any unexplained differences. `features/load`, `features/loadapi` and `functions/guile` are skipped, because this build leaves those parts out.

In a mounted host folder, timestamp rounding can make a freshly touched `bye.mk` look older than its source. The last eight checks of `options/dash-f` may each print one extra `touch bye.mk` as make rebuilds it.

## Record Linux results

Extract the pinned archive, then run `./configure --prefix=/usr --disable-dependency-tracking --without-guile --disable-load --disable-nls`, `make -C lib -j2` and `make -j2 make`. From the repository root, with `native` set to the resulting executable, run these lines. Bubblewrap puts that executable at `/usr/bin/make`, where the recorded submakes look for it.

```sh
tests=packages/make/tests
source=$(bun -p 'require("./packages/make/sources.lock.json").upstream.archiveSha256')
for set in linux shell output-sync; do
  bwrap --dev-bind / / --ro-bind "$native" /usr/bin/make \
    bun scripts/record-linux-cases.ts "$tests/$set-cases.ts" "$tests/$set-recording.json" "$source" "make=$native"
done
bunx --no-install standards oxfmt "$tests"/*-recording.json
```
