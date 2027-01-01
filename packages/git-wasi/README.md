# Waffle git-wasi

This recipe builds unmodified Git 2.56.0 for `wasm32-wasip1-threads` and links the shared static zlib 1.4 from [`packages/static-libs`](../static-libs/README.md). Waffle installs one executable at `/usr/bin/git` with the alias `/bin/git` and mode `0755`. Wafflify prepares both the main entry and the pthread entry for continuation fork.

```sh
bun scripts/build-family.ts git-wasi
```

Git uses its default thread counts for grep, packing and index work. The runtime allows four secondary threads per process and 32 MiB of memory per threaded image. The build reserves a 1 MiB stack. Git sizes its index preload pool from the index entry count. At 2,500 entries it requests a fifth thread. For larger indexes, disable preloading on commands that use it.

```sh
git -c core.preloadindex=false diff
```

Hooks, external filters, editors and pagers need their executables installed. Local transport such as `git clone --no-local` also needs a shell at `/bin/sh` and an upload-pack command. The test suite supplies a restricted helper for its fixture repository. The public package contains only Git and its release files. This build omits HTTP and HTTPS transport.

A shell continues as soon as `git credential-cache store` returns. A caller awaiting the command through the runtime API waits until the cache daemon exits.

This build lacks `iconv`, so `rebase` can silently corrupt a Shift-JIS commit message, and `cherry-pick` and `commit --amend` can succeed with a warning and the same corruption. `log` can return unconverted bytes, and `format-patch` can label the subject with the wrong encoding in either direction, so `git am` can commit garbled text. A separate fix will enable `iconv` once the C library reports characters the target encoding cannot represent instead of silently replacing them with `*`.

See the [build recipe](build-recipe.json) and [pinned sources and licenses](sources.lock.json).
