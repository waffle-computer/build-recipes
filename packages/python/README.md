# Waffle Python

CPython 3.15.2 and its standard library packaged as raw release objects for Waffle.

The recipe builds and verifies the interpreter, standard library archive (`python-stdlib.tgz`),
producer receipt (`python-build.json`), derivation receipt (`python-program.json`), and combined
notices (`THIRD_PARTY_NOTICES.txt`). Consumers install Python from the `waffle-program-release/4`
catalog using `@waffle-os/runtime` and `@waffle-os/runtime/programs`.

Stage a qualified producer artifact into `dist/`:

```sh
node scripts/stage-assets.ts --receipt-sha256 HEX /path/to/accepted-python-artifact
```

[Runtime contract](docs/python.md) · [Build and provenance](docs/python-build.md) · [Package integration](docs/package-integration.md)
