# Python

The `python` family builds the official CPython 3.15.2 `wasm32-wasip1` interpreter as raw release
objects (`python.wasm`, `python-program.json`, `python-build.json`, `python-stdlib.tgz`, and
`THIRD_PARTY_NOTICES.txt`) for the Waffle runtime the page already owns.

Consumers register Python from the `waffle-program-release/6` catalog through
`defineProgramPackage` and `installPrograms` from `@waffle-os/runtime/programs`. The interpreter
links Waffle's shared Preview 1 cwd routing object (`waffle-process.o`) so the kernel's requested
cwd establishes libc cwd before `main` while ordinary `env.PWD` passes through unchanged.

The canonical program path is `/usr/bin/python`. `/usr/bin/python3` and `/bin/python3` are aliases
of that same program, so a shell can find `python3` through `/usr/bin` or `/bin` on `PATH`. The
standard library is in `/usr/local/lib/python3.15`, under CPython's default prefix, where CPython
finds it whatever the program is called. Loading is lazy: registration does not fetch `python.wasm` or `python-stdlib.tgz`. The first execution loads the interpreter and
hydrates the standard library, and concurrent launches share that work.

Serve the [qualified build](python-build.md) with `python.wasm`, `python-stdlib.tgz`, the notices,
and the license inventory. Serve `python-stdlib.tgz` as stored, without a `Content-Encoding`
header, so fetch returns the compressed bytes for SHA-256 verification before decompression.

The supported slice is `--version`, `-c`, script files and arguments, standard-library imports
including `json`, `os`, `sys`, and `sysconfig`, ordinary guest file I/O, stdin/stdout/stderr, exit
status, and the caller's requested cwd for `os.getcwd()` and relative paths. The `socket` module
works over Waffle's kernel sockets: TCP and UDP on the runtime's loopback, `getaddrinfo` through
the kernel's `/etc/hosts` and its DNS forwarder, and `getservbyname` through `/etc/services`.
Names, datagrams, and connections outside the loopback leave only through the `resolve`,
`datagram`, and `connect` egress the page passes as `networkEgress` when it launches Python;
without them, lookups fail with `EAI_AGAIN` and external sends with `ENETUNREACH`. `asyncio` runs
with TCP servers, Unix sockets, and pipes. Threads, TLS (`ssl`), pip, dynamic native extensions, and
interactive REPL behavior are outside this slice.

## Subprocesses

`subprocess` starts other installed programs, with pipes, timeouts, `cwd`, `env`, `umask`, `pass_fds`
and `close_fds`. `shell=True` and `os.popen` need a program at `/bin/sh`, which this package does not
bring. Some things cannot work or wait for something else:

- There is no `os.fork`, so `preexec_fn` raises `ValueError`. So do `user`, `group` and
  `extra_groups`.
- `start_new_session` and `process_group` raise `NotImplementedError`, because `posix_spawn` in the
  pinned C library refuses both. They work once it passes them on.
- `asyncio.create_subprocess_exec` and `create_subprocess_shell` raise `NotImplementedError` before
  they start anything. `asyncio` waits for a child with a thread or a `pidfd`, and there is neither.
- Waffle 0.0.212 refuses to start a script that begins with `#!`, with `PermissionError`. Start its
  interpreter with the script as an argument.

## Payload ownership and cleanup

The stdlib loader checks the compressed length, takes a private copy of supplied bytes, and
verifies the SHA-256 digest before decompression. It reads through gzip EOF and checks the tar
length, paths, file count, and total size before creating directories or files. It writes up to
eight independent files at once and syncs the filesystem before returning the interpreter.

A failed load or early disposal aborts both downloads, waits for caller callbacks and outstanding
writes, and rolls back its own unchanged files. A later launch can retry a failed load. Existing
identical regular files are borrowed; different files, directories, and symlinks at payload file
paths cause a collision.

Disposal joins active loading and removes only files this payload created whose bytes remain
unchanged, preserving directories, borrowed or modified files, and caller data. If the caller
already disposed its runtime, the payload makes no further filesystem calls.
