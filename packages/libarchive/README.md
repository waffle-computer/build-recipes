# bsdtar and unzip

Libarchive 3.8.12 builds two commands from one [unmodified release](sources.lock.json).
`bsdtar` creates and reads archives. `unzip` is upstream bsdunzip. Both link
[static codecs](../static-libs/README.md) for gzip, bzip2, xz and Zstandard.

```sh
bsdtar -caf project.tar.zst -C src .
bsdtar -tf project.tar.zst
unzip -p project.zip README.md
```

Run `bun scripts/build-family.ts libarchive` at the repository root.
The [Linux cases](tests/linux-cases.ts) use archives made with GNU tar, Python's
tarfile and zipfile, and the same bsdtar build options as the guest. The sparse
fixture has data at offsets 0 and 1048576. The ZIP64 fixture uses
`--format=zip --options=zip:zip64` on a small ustar input.

## Differences from tar

The upstream CLI accepts metadata flags such as `--acls` and `--xattrs`
even when the build has no support for restoring them. It can start external
filters if the guest has those commands. The default extraction checks still
reject `..` and strip leading slashes. The error for a rejected parent path
ends in `Success` on Waffle and returns status 1.

A sparse file keeps its contents. Repacking a file with a 1 MiB hole into a
PAX archive took 1,050,624 bytes on Waffle and 7,680 bytes on Linux. The
[acceptance tests](tests/acceptance.ts) compare the restored bytes and check
that a rejected parent path leaves its target unchanged.

For a ZIP member named `x\377.txt` with a literal byte 0xff, `unzip -p`
matches `*.txt` in the default UTF-8 locale. The pattern `x?.txt` skips
that member on Waffle. Linux glibc matches it. With `LC_ALL=C`, both
patterns match on both systems. Both tar commands match both patterns
with `--include` and `--exclude` in either locale.
