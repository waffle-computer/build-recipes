# `@waffle-os/init`

Generic, zero-external-dependency POSIX PID 1 (`/sbin/init`) and power/sync multi-call binary for Waffle WASI runtimes (`wasm32-wasip1`, continuation fork profile).

## Multi-call applets (`argv[0]` basename)

- `/sbin/init`: PID 1 supervisor, orphan reaper (`waitpid(-1, WNOHANG)`), `/etc/init.toml` v1 loader, `/run/init.sock` control server, and optional `/run/waffle-host.sock` lifecycle client. Refuses to run as non-PID-1 unless invoked with `--check-config [path]`.
- `/sbin/reboot`, `/usr/bin/reboot`: requests ordered reboot via `/run/init.sock` (fallback `kill(1, SIGTERM)`); `-f` calls `sync(2)` (unless `-n`) and `reboot(RB_AUTOBOOT)` directly.
- `/sbin/poweroff`, `/usr/bin/poweroff`: requests ordered poweroff via `/run/init.sock` (fallback `kill(1, SIGUSR2)`); `-f` calls `sync(2)` (unless `-n`) and `reboot(RB_POWER_OFF)` directly.
- `/sbin/halt`, `/usr/bin/halt`: requests ordered halt via `/run/init.sock` (fallback `kill(1, SIGUSR1)`); `-f` calls `sync(2)` (unless `-n`) and `reboot(RB_HALT_SYSTEM)` directly.
- `/usr/bin/sync`: calls `sync(2)` and exits `0`.

## `/etc/init.toml` (v1)

```toml
version = 1
shutdown_timeout_ms = 2000

[console]
command = ["/bin/bash", "--login"]
cwd = "/home/user"
respawn = false
motd = "/etc/motd"

[env]
PATH = "/usr/bin:/bin:/sbin"
HOME = "/home/user"
SHELL = "/bin/bash"
TERM = "xterm-256color"
```

## Shutdown

1. Every process gets `SIGTERM`.
2. An interactive shell ignores `SIGTERM`. When the shells `init` started are all that is left and wait at their prompts, they get `SIGHUP`, save their history and leave. One that is still there half a second later gets it again, because bash can miss a `SIGHUP` that arrives while it draws its prompt. Any other program still running keeps this step waiting, so a program that handles `SIGTERM` has the whole timeout to finish.
3. Whatever is left after `shutdown_timeout_ms` gets `SIGKILL`. Then `init` calls `sync(2)` and `reboot(2)`.

The second step covers `bash`, `dash` and `sh` started by `init` with options only. A script, a `-c` command, a program the shell replaced itself with, a stopped job and a shell started from another shell wait for the timeout if `SIGTERM` doesn't end them. An interactive shell's own `TERM` trap can be cut short by the hangup.

## Control protocols (NDJSON, max 16 KiB/frame)

- `/run/init.sock` (`0600`, `O_CLOEXEC`): accepts `{"cmd":"reboot"|"poweroff"|"halt"|"status","timeout_ms"?:N}` and replies `{"ok":true,...}` or `{"ok":false,"error":"..."}`.
- Optional `/run/waffle-host.sock` (`O_CLOEXEC`, skipped cleanly when absent): sends `{"role":"init-lifecycle"}`, reads `{"ok":true,"console":{"tty":"/dev/console","generation":G0}}`, handles `open-tty` / `close-tty` / `shutdown`, and emits `tty-started` / `tty-exited` / `tty-failed`.

### `tty-failed`

```json
{
  "event": "tty-failed",
  "tty": "/dev/pts/1",
  "generation": 9,
  "error": "fork failed: errno=6",
  "errno": 6
}
```

- `error` is a sentence for people. Don't parse it.
- `errno` is the error number that the failed system call set. It is left out when no system call failed, for example when the terminal was closed before its program started.

`errno` uses WASI numbers, which differ from Linux. Waffle's libc has the same values, so the number also matches `<errno.h>` in a guest program. Two of them mean that the machine is full:

| Name     | WASI | Linux | Meaning                             |
| -------- | ---- | ----- | ----------------------------------- |
| `EAGAIN` | 6    | 11    | Too many programs are running.      |
| `ENOMEM` | 48   | 12    | There is no memory for the program. |

`init` is only asked to start a program on a terminal that exists. Running out of terminals (`ENOSPC`, 51) is an error of the call that opens one.
