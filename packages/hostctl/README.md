# `@waffle-os/hostctl`

Zero-external-dependency multi-call CLI (`/usr/bin/hostctl`, aliased to `/usr/bin/pkg`, `/usr/bin/status`, `/usr/bin/save`, `/usr/bin/reset`) for communicating with a Waffle browser host over `/run/waffle-host.sock` (or `WAFFLE_HOST_SOCK`).

Kept completely separate from `@waffle-os/init` so PID 1 remains 100% browser-agnostic.

## Wire protocol (NDJSON over `AF_UNIX` `SOCK_STREAM`)

- Client sends one request line (no guest stdin bytes are ever forwarded):
  ```json
  { "cmd": "pkg", "argv": ["list"], "cwd": "/home/user" }
  ```
- On `SIGINT`/`SIGTERM`, client sends `{"type":"cancel"}\n`, closes the socket (revoking any pending host confirmation UI), and exits `128 + sig`.
- Host streams zero or more output lines and terminates with an exit or error frame:
  - `{"type":"stdout","data":"..."}`
  - `{"type":"stderr","data":"..."}`
  - `{"type":"exit","code":0}`
  - `{"type":"error","message":"...","code":1}`
