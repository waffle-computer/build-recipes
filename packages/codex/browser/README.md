# Codex in a browser

The host owns the runtime, terminal, and storage. Install the two prepared Wasm files together. Supply the Wafflify receipt for each. Serve the recipe's configuration and your CA bundle beside them. The archive includes the configuration and the optional approval rules.

This example runs the CLI in a fresh runtime. Serve the files from the same origin and use the Waffle Vite plugin for the runtime workers.

```ts
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage, type PreparedReceipt } from "@waffle-os/runtime/programs"
import {
  codexAccount,
  codexCommands,
  codexPrograms,
  installSettings,
} from "@waffle-os/codex-browser"

async function asset(file: string) {
  const response = await fetch(file)
  if (!response.ok) throw new Error("Could not load a required file.")
  return response
}
async function program(file: string) {
  const prepared: PreparedReceipt = await (await asset(file + ".json")).json()
  return { wasm: new URL(file, location.href), prepared }
}
const programs = codexPrograms({
  codex: await program("codex.wasm"),
  helper: await program("codex-code-mode-host.wasm"),
})
const pkg = defineProgramPackage({ name: "codex", programs })
const runtime = createRuntime({ programs: { onDemand: [pkg] } })
try {
  await runtime.programs.ready
  const home = "/users/guest"
  await installSettings(runtime.filesystem, {
    config: await (await asset("config.toml")).text(),
    certificates: await (await asset("certificates.txt")).text(),
  })
  const account = codexAccount(runtime.filesystem, home)
  await account.prepare()
  const { path, env } = codexCommands({ home }).start()
  const result = await runtime.run(path, ["--version"], { env, cwd: home })
  if (result.exit?.kind !== "exited" || result.exit.code !== 0) throw new Error("Codex failed.")
} finally {
  await runtime.dispose()
}
```

For an interactive session, pass the command's arguments, environment and a PTY to `runtime.spawn`. Give Bash the same `codexEnvironment({ home })`. Use `codexSettings` for a list of system files if you manage the filesystem yourself. The system configuration turns off automatic daemon installation. A plain `codex` or `codex resume --last` can then run in Bash. The explicit commands keep `--no-daemon` to skip daemon discovery too.

Call `account.prepare()` once when opening a home. It clears unfinished login files. For sign-out, pass `account.signOut` a callback that runs `commands.logout()` and returns a success boolean. Check both `signedOut` and `loginRemoved`. Call `account.removeLogs()` after the last session in the runtime stops.

Create one `SignIn` or `mountSignIn` per process. Call `runs` with its PID, `wrote` for its PTY output and `look` after each frame. Only the view may see the link or code. Block copying while the view reports sensitive output or `hasSignIn` matches the screen. Never log the screen or callback URL. Dispose the view and file imports on exit.

## Owning the relay

Pass `codexNetwork(location.origin)` as the browser's network egress and dispose it when the runtime closes. On the server, `startRelay` launches the supplied executable on a system-assigned loopback port. It waits for the relay's ready event and a successful `/readyz` reply. It permits only the Codex destinations. Each start uses a fresh signing secret in the child environment. The private configuration file is removed as soon as startup finishes.

Give `origin` the exact public origin the browser sends. Behind a proxy, use a configured value such as `https://shell.example.org`, with the public port if it is nonstandard. Leave off the path and trailing slash. Forward the browser's Origin header and WebSocket upgrades unchanged. Do not derive the allowed origin from request headers.

The owner handles signals. Call `dispose()` when the server stops, including after a failed bind. The `exited` promise gives the exit code and whether disposal requested the stop. On Linux with `/usr/bin/setpriv`, the relay also dies if its parent is killed. On other systems arrange that with the process supervisor.

```ts
import { startRelay, type RelayLane } from "@waffle-os/codex-browser/server"

const stopped = Promise.withResolvers<void>()
const stop = () => stopped.resolve()
process.on("SIGINT", stop).on("SIGTERM", stop)
try {
  const relay = await startRelay({
    executable: "/usr/local/bin/waffle-relay",
    origin: "https://shell.example.org",
  })
  try {
    const server = Bun.serve<RelayLane>({
      hostname: "127.0.0.1",
      port: 3000,
      websocket: relay.websocket,
      async fetch(request, server) {
        const reply = await relay.handle(request, server)
        // Serve your application here when no route matched.
        return reply === null ? new Response(null, { status: 404 }) : reply
      },
    })
    const exit = await Promise.race([stopped.promise, relay.exited])
    await server.stop(true)
    if (exit && !exit.expected) throw new Error("The relay stopped unexpectedly.")
  } finally {
    await relay.dispose()
  }
} finally {
  process.off("SIGINT", stop).off("SIGTERM", stop)
}
```

If you already supervise a relay, use `relayRoutes` with its port, signing secret and public origin. It exposes the same handlers and the relay configuration. Its `dispose()` closes the routes only.
