# Commands that are uutils without changes

`base64`, `basename`, `comm`, `dirname`, `ln`, `nproc`, `od`, `paste`, `readlink`, `realpath`, `rmdir`, `tac`, `tee` and `truncate` are built from uutils 0.13.0 at revision `07763857f6b9a547742a994b58aef0ccd036198b`. Each is its own file, so a page loads only the commands it starts.

[`crates/unmodified`](../crates/unmodified) has one line for each command, which calls uutils. No source is copied and no crate is replaced.

Three commands have an entry of their own on WASI.

`tee` has [one](../crates/unmodified/src/bin/tee/wasi.rs). uutils ignores SIGPIPE for `-p` and SIGINT for `-i` only in its Unix build, so the entry does that before it calls uutils. It also keeps a closed standard output or error closed. Otherwise the first file that `tee` opens would take its number, and receive every byte twice or the error messages.

`dirname` has [one](../crates/unmodified/src/bin/dirname/wasi.rs) that refuses a folder whose name isn't UTF-8. uutils would answer `.` and report success.

`truncate` has [one](../crates/unmodified/src/bin/truncate/wasi.rs) that refuses `-o` (`--io-blocks`). uutils asks for the size of a file's blocks only in its Unix build. Here it would take 512 bytes, where Linux and the C library say 4096.

## Commands that wait

Rust's WASI target has no `std::os::unix`, and uutils leaves out or can't compile the parts that need it. A build that would skip those parts silently is not offered.

| Command   | What it needs                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `chmod`   | `PermissionsExt::from_mode` and `MetadataExt::mode`. The whole source is `cfg(unix)`, so on WASI it compiles to an empty crate |
| `stat`    | `MetadataExt` (`mode`, `dev`, `blocks`), `FileTypeExt`, and uucore's `statfs` and `entries`                                    |
| `id`      | uucore's `entries`, `getlogin`, and the `getuid` family of rustix                                                              |
| `whoami`  | uutils' `get_username`, which exists for Unix and Windows only                                                                 |
| `timeout` | uucore's `process` and `signals`, to wait for a child and signal it                                                            |
| `df`      | uutils' own Unix part, `fs_usage` and `filesystem_for_path`. The kernel and the C library already answer `statfs`              |
| `du`      | `MetadataExt` (`blocks`, `ino`, `dev`)                                                                                         |
| `mktemp`  | `OpenOptionsExt::mode` and `PermissionsExt::from_mode`: without them other users can read the new file                         |
| `split`   | `std::process::Command` for `--filter`, and `std::env::temp_dir`                                                               |
| `uname`   | The Unix part of `platform-info`. Without it the answers are constants, and the kernel isn't asked                             |

## Differences from uutils on Linux

- `tee` with a closed standard output reports the failed write and ends with 1, as GNU does. uutils on Linux ends with 0.
- `tee FILE` and `od` with a closed standard input report the failed read and end with 1, as GNU does. uutils on Linux ends with 0.
- `tee -p` without files doesn't notice at once that nobody reads its output any more. It ends at the next input or at the end of input.
- Other commands don't look after a closed standard input. `tac` ends with 0 and says nothing, where uutils on Linux reports an error and ends with 1. `paste - FILE` and `comm - FILE` read `FILE` in place of standard input, because it gets the free number.
- `ln -sf` removes the old link before it makes the new one. uutils on Linux replaces it in one step, so there the name is never missing.
- `truncate` opens a named pipe instead of refusing it.
- `rmdir LINK/` says `Not a directory` instead of `Symbolic link not followed`.
- Some error texts are those of the C library: `Symbolic link loop`, `Filename too long`.
- A name that isn't UTF-8 appears in a message as `"a\xFF"` instead of `$'a\xFF'`. Output that is data, such as what `readlink` prints, keeps the bytes.

## Tests

[`unmodified-cases.ts`](../fixtures/unmodified-cases.ts) lists the command lines: ordinary use, errors, names with spaces and with bytes that aren't text, links, missing rights, and a closed output or error. A browser test runs the commands in bash, with pipes that close early. `record:unmodified` runs them on Linux with the same uutils and with GNU coreutils, and keeps output, error text, exit code and every change to the files. The Waffle test must match uutils exactly, except where a case names the difference. The recording also shows each case where uutils itself differs from GNU.

```sh
bun run --cwd packages/coreutils record:unmodified
bun run --cwd packages/coreutils test:unmodified:wasi
```
