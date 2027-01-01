# diffutils compatibility

This package compiles all four programs in GNU diffutils 3.12. It does not substitute a JavaScript diff algorithm or recognize a fixed set of command lines.

The 24-case corpus in `tests/cases.ts` runs against native GNU diffutils 3.12 and the staged Wasm guests with identical files, arguments, stdin, locale, and timezone. It compares exit status, stdout, and stderr exactly. Covered workflows include unified and context output, custom context widths, `-q`, `-r`, `-N`, `-w`, `-b`, ordinary and silent `cmp`, `cmp -l`, stdin, missing files, and exit statuses 0, 1, and 2.

The Waffle acceptance test runs the same corpus through the optional on-demand catalog. Unified and context file headers are excluded there because the in-memory filesystem assigns different timestamps. The Node WASI command harness (`tools/program-wasi-command.ts`) still checks those headers byte for byte against native GNU diffutils 3.12, and verifies non-root relative `diff` and `cmp` runs with `PWD` absent or forged.

The Linux recording in `tests/linux-recording.json` also checks dates with fixed file times, binary input, directory ordering, color and pagination. The terminal cases interrupt a colored line and check that `diff` resets the color before it exits by signal. Pagination cases run when the catalog includes Dash.

`tests/sdiff-recording.json` has the merges of `sdiff -o` in a terminal: every answer at the prompt, and Ctrl-C and Ctrl-\ while the editor of a long merge runs. Both recordings come from the native build of `scripts/build-native-oracle.ts`, which uses `fork`.

## Scope and known differences

- `--paginate` runs `pr -h HEADER` through `/bin/sh`. Install `pr` separately. A nonzero pager status gives exit 2. If the pager is missing or stops reading early, `diff` can receive SIGPIPE before it sees the status.
- With `LC_ALL=C.UTF-8`, `diff -c` prints a date as `Fri Jan  1 00:33:20 2027`, as in the `C` locale. Linux prints `2027-01-01 00:33:20.901000001 +0000`. The C library reports `C` for the time category of `C.UTF-8`.
- Folders list their files in byte order in every locale, because the C library's `strcoll` compares bytes. Linux gives the same order in `C` and `C.UTF-8`, and a different one in locales such as `en_US.UTF-8`.

## Recheck

```sh
node packages/diffutils/tests/record-oracle.ts
node packages/diffutils/scripts/test-diffutils.ts
bun test packages/diffutils/tests/diffutils-wasi.test.ts
```

`GNU_DIFF` and `GNU_CMP` can select the native 3.12 oracle executables. Every subprocess has a 15-second deadline. `dist/diffutils.sizes.json` records raw, name-stripped, and Brotli sizes for each guest.
