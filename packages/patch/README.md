# GNU patch

GNU patch 2.8 installs at `/usr/bin/patch` and `/bin/patch`. To check a Git diff before applying it and saving backups, run

```sh
patch --dry-run -p1 -i change.diff
patch -b -p1 -i change.diff
```

The [recipe](scripts/build-patch.ts) builds the [pinned archive](sources.lock.json) unchanged with merge support. It disables extended attributes because the guest filesystem does not provide them. Applying an ed script requires a separate `ed` on the guest PATH.

Build and verify with `bun scripts/build-family.ts patch`. To refresh the [Linux results](tests/linux-recording.json), unpack the same archive and run `./configure --disable-dependency-tracking --disable-xattr ac_cv_path_ED=ed && make -j2` there. Then run this from the repository root with the archive digest and the path to the native binary.

```sh
bun scripts/record-linux-cases.ts packages/patch/tests/linux-cases.ts packages/patch/tests/linux-recording.json \
  SOURCE_SHA256 patch=PATH/src/patch
```
