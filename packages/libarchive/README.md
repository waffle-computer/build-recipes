# unzip

This recipe installs libarchive 3.8.12's unmodified `bsdunzip` as
`/usr/bin/unzip` and `/bin/unzip`. It reads ZIP and ZIP64 archives with
Deflate, bzip2, LZMA and Zstandard members. The build omits external crypto
libraries, so encrypted archives may fail.

```sh
unzip -l project.zip
unzip -t project.zip
unzip -p project.zip README.md
unzip -n project.zip -d output
```

The default UTF-8 locale treats `?` as one character. For a name containing
the byte 0xff, `*.txt` matches `x\377.txt` but `x?.txt` skips it. Use
`LC_ALL=C unzip -p project.zip 'x?.txt'` to match by byte.

Unzip skips a member named `../outside`, prints
`unzip: skipping insecure entry '../outside'` to stderr and can exit
successfully after extracting the other members. Check stderr if skipped
members matter.

Build with `bun scripts/build-family.ts libarchive`. The [source lock](sources.lock.json)
pins libarchive. [Static libraries](../static-libs/README.md) supply the four
codecs. The [Linux cases](tests/linux-cases.ts) use small ZIP fixtures with
fixed timestamps and include a forced ZIP64 archive.
