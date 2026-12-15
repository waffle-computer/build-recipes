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

## Control protocols (NDJSON, max 16 KiB/frame)

- `/run/init.sock` (`0600`, `O_CLOEXEC`): accepts `{"cmd":"reboot"|"poweroff"|"halt"|"status","timeout_ms"?:N}` and replies `{"ok":true,...}` or `{"ok":false,"error":"..."}`.
- Optional `/run/waffle-host.sock` (`O_CLOEXEC`, skipped cleanly when absent): sends `{"role":"init-lifecycle"}`, reads `{"ok":true,"console":{"tty":"/dev/console","generation":G0}}`, handles `open-tty` / `close-tty` / `shutdown`, and emits `tty-started` / `tty-exited` / `tty-failed`.
