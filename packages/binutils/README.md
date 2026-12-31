# Binutils

Builds `strings` from GNU Binutils 2.47 for `/usr/bin/strings`. The other programs of Binutils are not included.

`strings` prints the text it finds in any file. By default it reads the whole file. With `-d` it reads only the loaded sections of an object file: WebAssembly modules, ELF files of every machine, and the members of an archive. Other object formats, such as PE and Mach-O, are read whole.

The ELF files of all machines go through the generic readers of libbfd. Configure adds those once a 64-bit ELF target is enabled, so the build enables the smallest one, `amdgcn`. The x86-64 target would add about 0.3 MB, with the same answers for x86-64 programs, objects and archives.

```sh
bun scripts/build-family.ts binutils
bun run --cwd packages/binutils test:source
bun run --cwd packages/binutils test:wasi
```

`tests/linux-cases.ts` holds commands, and `tests/linux-recording.json` what the same version answers on Linux. Record them again after a change to the commands or the version:

```sh
native=$(bun run --silent --cwd packages/binutils build:native | tail -1)
bun scripts/record-linux-cases.ts packages/binutils/tests/linux-cases.ts \
  packages/binutils/tests/linux-recording.json \
  154ab23b60070e8f27013c22977f1129425d67d1e8acd6e13010e617811e4cff "strings=$native"
```

A few errors read differently from a 64-bit Linux with glibc, as they do on every 32-bit system without glibc: unknown options, a negative length, and a loop of links. `tools/browser/binutils-acceptance.ts` lists and checks them.

See [the source lock](sources.lock.json) for the archive and its licenses.
