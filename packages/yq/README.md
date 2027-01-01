# yq

Mike Farah's [yq](https://github.com/mikefarah/yq) 4.55.1 as `/usr/bin/yq` and `/bin/yq`. It reads and changes YAML, and converts between YAML, JSON, XML, TOML, properties, CSV, INI, HCL and Lua.

```sh
yq -i '.image.tag = "1.10"' deployment.yaml
yq -o json '.services[] | select(.port > 1024)' compose.yaml
yq ea 'select(fi == 0) * select(fi == 1)' base.yaml local.yaml
```

Comments, anchors and key order stay when a file is rewritten, and so do the file's rights. `-i` refuses a file that nobody may write.

Two options have other meanings than in the `yq` of some shell emulators. `-s` names an output file for each result and writes those files, it doesn't collect the input into an array. For an array use `yq ea '[.]'`. `-c` changes how lists are indented. For JSON on one line use `-o json -I 0`.

## What is in the program

yq and its 25 Go modules are compiled from their unmodified releases with the official Go 1.27.5. Go's standard library isn't quite the official one. Waffle's Go SDK replaces four of its files while Go compiles, so that a program sees and keeps file rights and asks the kernel for the current folder:

- `internal/syscall/unix/at_wasip1.go`
- `os/stat_wasip1.go`
- `syscall/fs_wasip1.go`
- `syscall/syscall_wasip1.go`

The SDK comes with `@waffle-os/runtime`, and `installGo` in its tooling prepares the four files. The recipe needs a runtime that has the SDK and packs Go programs.

The program is large: 26.3 MB, and 4.8 MB to download with Brotli. The first start compiles it and took 0.5 to 0.7 s on a desktop, later starts 12 to 19 ms (medians in Chromium, Firefox and WebKit).

Large files are slower than on Linux. Printing 1.3 MB of YAML took 1.7 to 2.6 s, against 0.3 s natively on the same machine. yq keeps a whole file in memory and needs about 350 MB for that one, so it may use up to 3.75 GiB, more than the usual 256 MiB.

One module, `github.com/hashicorp/hcl/v2`, is under the Mozilla Public License 2.0. The notices file says where its source is, and the corresponding-source archive of a release contains it along with every other module, yq and Go.

## Differences from Linux

- Go has other texts for the kernel's errors in a WASI program. They begin with a capital letter, as in `open a.yaml: No such file or directory`, and some have other words, such as `Too many symbolic links` for `too many levels of symbolic links`. `yq -i ''` says `Invalid argument`, where Linux reports a missing file.
- yq never colors its output by itself, because the module that looks for a terminal always answers no. `-C` turns colors on.
- `tz("Asia/Tokyo")` needs `ZONEINFO=/usr/share/zoneinfo` in the environment. Go's library looks for no time zones in a WASI program. `tz("UTC")` works without.
- The `system` operator can't start programs, even with `--security-enable-system-operator`. Go has no processes for WASI.

## Build and test

```sh
bun scripts/build-family.ts yq
```

The [source lock](sources.lock.json) pins yq, Go and the modules by SHA-256. The build serves the modules to Go from a folder, so it needs no network once the archives are there, and `go.sum` is checked as usual. Packing takes about five minutes and several GB of memory. Don't pack yq twice at the same time.

`tests/linux-recording.json` holds what the same version answers on Linux. After changing `tests/linux-cases.ts` or the version, record it again from the repository root:

```sh
bun run --cwd packages/yq build:native
bun scripts/record-linux-cases.ts packages/yq/tests/linux-cases.ts packages/yq/tests/linux-recording.json ARCHIVE_SHA256 yq=packages/yq/.build/native/yq
```

After a new version, also run `node packages/yq/scripts/build-yq.ts --record`. It lists the files that Go compiles and collects their notices. `notices` in `sources.lock.json` has the licenses of data and code that modules name without a text; its paths contain the version of each module. For a new Go, put its version into `tools/licenses/go-std/VERSION` and run `bun scripts/record-library-notices.ts go-std GOROOT`.
