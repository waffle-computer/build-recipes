# Binutils

Builds `strings` from GNU Binutils 2.47 for `/usr/bin/strings`. The other programs of Binutils are not included.

`strings` prints the text it finds in any file. By default it reads the whole file. With `-d` it reads only the loaded sections of an ELF file, of any machine. Everything else is still read whole, archives and WebAssembly modules included, as on Linux: Binutils looks for sections in single object files, and marks none as loaded in a module.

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

## Differences from 64-bit Linux

- **`-e L` and `-e B` stop at a character of four `0xff` bytes.** The text after it is lost, without a message. `strings` keeps a character in a `long`, and where that has 32 bits this value is the same as the end of the file. The unmodified source does the same on 32-bit Linux.
- `-n -3` runs out of memory instead of saying that the length is too big, also because of the 32-bit `long`.
- Errors about unknown options and loops of links have other words than with glibc.

`tools/browser/binutils-acceptance.ts` checks each of them.

See [the source lock](sources.lock.json) for the archive and its licenses.
