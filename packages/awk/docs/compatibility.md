# awk compatibility

Both the native reference and the Wasm program compile the same unmodified One True Awk 20260426 archive. The 43 [reference examples](../tests/awk-cases.ts) cover field selection, separators, regular expressions, arithmetic, arrays, functions, substitutions, CSV, multiple files, exits and diagnostics. Both the Node WASI command runner and Waffle replay them. They also check relative paths with a missing or misleading `PWD`.

## Commands and pipes

Install a guest shell at `/bin/sh`, such as dash, and the programs the script invokes. The Waffle process profile supplies `system`, `popen` and `pclose`. The [Linux cases](../tests/linux-cases.ts) compare output, exit codes and files with the native build. Process tests run in Waffle with the shell installed. The standalone Node WASI command runner cannot start guest children.

- `system()` returns the command's exit code. If a signal kills the shell, awk returns 256 plus the signal number, with another 256 for a core dump.
- While `system()` waits, awk ignores SIGINT. Ctrl-C ends the command, `system()` returns 258 and the script goes on.
- `close(command)` returns 0 when awk closes a pipe and waits successfully, even if the command failed. Closing the same pipe again returns -1.
- Awk flushes standard output before starting a command. Files opened by redirected `getline` and `print` are marked close-on-exec. A child can inherit the current named input file passed on the command line. The upstream reader opens that file separately and leaves its descriptor open across exec on Linux and Waffle.
- The C library writes the first line of standard output at once and buffers the rest. glibc also buffers the first line. Call `fflush()` where the order with a command that is still running matters.
- With a closed output pipe, the writer receives SIGPIPE. The shell supplies diagnostics for missing commands.

## Runtime checks

The paths `/usr/bin/awk` and `/bin/awk` share one lazy program. Removing the registration preserves caller files and waits for running code to stop. The test interrupts a nonterminating script with SIGINT and checks status 130.

The evaluator uses `setjmp` and `longjmp` for nonlocal exits, including exits from nested functions and `END`. The shared wasi-sdk 35 build flags enable standard Wasm exception handling and link the sysroot's `libsetjmp.a`. The package verifier checks the source identity, program derivation and compressed files.
