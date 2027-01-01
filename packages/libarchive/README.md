# unzip

This recipe installs libarchive 3.8.12's unmodified `bsdunzip` as
`/usr/bin/unzip` and `/bin/unzip`. It reads ZIP and ZIP64 archives with
Deflate, bzip2, LZMA and Zstandard members.

```sh
unzip -l project.zip
unzip -t project.zip
unzip -p project.zip README.md
unzip -n project.zip -d output
unzip -O CP866 russian.zip
unzip -P secret private.zip
```

`-O` and `-I` name the encoding of member names that aren't UTF-8, such as
CP437, CP866, CP932 or ISO-8859-1. In the default locale the files get their
names in UTF-8.

## Limits

The C library's CP932 lacks the characters that NEC and IBM added, such as `①`,
`㈱` and `髙`. At the first name with one of them unzip stops with `Pathname
cannot be converted from CP932 to current locale`, exits with 1 and leaves out
the members after it.

Traditional ZIP encryption works, with `-P` or a password typed at the prompt.
AES needs a crypto library that this build doesn't have: unzip stops with
`Decryption is unsupported due to lack of crypto library` and exits with 1.

A program has at most 256 MiB of memory, and LZMA needs its whole dictionary at
once. A member with a 200 MiB dictionary unpacks, one with 256 MiB fails with
`lzma stream initialization error`.

Waffle can't set a file time before 1970. Extraction stops at a member with
such a date, with `Invalid argument` and exit status 1, and leaves out the
members after it.

The default UTF-8 locale treats `?` as one character. For a name containing
the byte 0xff, `*.txt` matches `x\377.txt` but `x?.txt` skips it. Use
`LC_ALL=C unzip -p project.zip 'x?.txt'` to match by byte.

Unzip skips a member named `../outside`, prints
`unzip: skipping insecure entry '../outside'` to stderr and can exit
successfully after extracting the other members. Check stderr if skipped
members matter.

## Build

Build with `bun scripts/build-family.ts libarchive`. The [source lock](sources.lock.json)
pins libarchive. [Static libraries](../static-libs/README.md) supply the four
codecs. The [Linux cases](tests/linux-cases.ts) use small ZIP fixtures with
fixed timestamps and include a forced ZIP64 archive.
