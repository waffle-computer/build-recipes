# `@waffle-os/hostctl`

The guest uses `hostctl` to send commands to the browser over `/run/waffle-host.sock`. Set `WAFFLE_HOST_SOCK` to use a different socket.

Run `hostctl --help` to list its aliases. Each alias sends the same request as `hostctl` followed by the alias and its arguments. For example, `pkg list` and `hostctl pkg list` both send the request below. The host handles the arguments, including requests for help.

## Wire protocol (NDJSON over `AF_UNIX` `SOCK_STREAM`)

- Client sends one request line (no guest stdin bytes are ever forwarded):
  ```json
  { "cmd": "pkg", "argv": ["list"], "cwd": "/home/user" }
  ```
- The client omits `cwd` if the directory is unavailable or its name contains invalid UTF-8. The host can still handle commands such as `status` that need no path. It must reject requests that require a working directory when `cwd` is missing.
- On `SIGINT`/`SIGTERM`, client sends `{"type":"cancel"}\n`, closes the socket (revoking any pending host confirmation UI), and exits `128 + sig`.
- Host streams zero or more output lines and terminates with an exit or error frame:
  - `{"type":"stdout","data":"..."}`
  - `{"type":"stderr","data":"..."}`
  - `{"type":"exit","code":0}`
  - `{"type":"error","message":"...","code":1}`
