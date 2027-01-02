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

## Settings and sessions

Install `@waffle-os/runtime` in the host application. It is a peer dependency. Use the recipe's `config.toml` as supplied. It sets the log directory and turns off automatic daemon installation so plain `codex` and `codex resume --last` work in Bash. The explicit commands keep `--no-daemon` to skip discovery too.

`installSettings` writes your TOML unchanged. If you have a filesystem writer, call `codexSettings` with the same inputs. Create the paths in `directories`, including `/tmp`, remove each path in `absent`, and write each `{ path, content }` in `files`. Omit `harmlessRules` to remove the previous approval rules. Supply the CA bundle unless the guest already has it.

Call `account.prepare()` once when opening a home. It clears unfinished login files. For an interactive session, pass the command's arguments, environment and a PTY to `runtime.spawn`. Give Bash the same `codexEnvironment({ home })`.

Create one `SignIn` or `mountSignIn` per terminal. Tell it which process or job owns the sign-in listener.

- If the program or shell has its own `runtime.spawn`, use `runs({ job })`. Set `job` to the initial PID from `await command.pid`. This covers Codex started inside Bash.
- If several terminals share a job, use `runs({ pid })` with the PID of the foreground Codex process. Call it again when the process changes. This clears the previous link and ignores late answers.

Pass `runs(undefined)` when the process ends or no PID is available. Call `wrote` for this terminal's PTY output and `look` after each frame. Only the view may see the link or code. Block copying while the view reports sensitive output or `hasSignIn(screen, issuer)` matches the screen. Use `DEFAULT_ISSUER` unless you supplied another issuer. Never log the screen or callback URL. Dispose the view on exit.

For sign-out, pass `account.signOut` a callback that runs the command from `commands.logout()` and returns a success boolean. Forward its `env` and `deadlineMs` to `runtime.run` along with the working directory and network egress. Check both `signedOut` and `loginRemoved`. Call `account.removeLogs()` after the last session in the runtime stops.

## Importing files

Use the destination's real absolute path. The writer refuses to follow links. It never overwrites an existing file. If a later item fails, earlier items stay in the folder and no paths are pasted. Pass the quoted paths to the terminal's paste method so it can apply bracketed paste. Dispose the returned handle when the terminal job ends.

```ts
import type { RuntimeFilesystem } from "@waffle-os/runtime"
import { importFiles, saveFiles } from "@waffle-os/codex-browser"

export function attachImports(
  element: HTMLElement,
  fs: RuntimeFilesystem,
  directory: string,
  terminal: { paste(text: string): void },
  status: (message: string) => void,
) {
  return importFiles(element, {
    save: (items, signal) => saveFiles(fs, directory, items, signal),
    paste: (text) => terminal.paste(text),
    status,
  })
}
```

## Owning the relay

Install `@types/bun` for the server and include `"bun"` in your TypeScript `compilerOptions.types`. Pass `codexNetwork(location.origin)` as the browser's network egress and dispose it when the runtime closes. On the server, `startRelay` launches the supplied executable on a system-assigned loopback port. It waits for the relay's ready event and a successful `/readyz` reply. It permits only the Codex destinations. Each start uses a fresh signing secret in the child environment. The private configuration file is removed as soon as startup finishes.

Give `origin` the exact public origin the browser sends. Behind a proxy, use a configured value such as `https://shell.example.org`, with the public port if it is nonstandard. Leave off the path and trailing slash. Forward the browser's Origin header and WebSocket upgrades unchanged. Do not derive the allowed origin from request headers.

The owner handles signals. Call `dispose()` when the server stops, including after a failed bind. The `exited` promise gives the exit code and whether disposal requested the stop. On Linux with `/usr/bin/setpriv` supporting `--pdeathsig`, the relay also dies if its parent is killed. On other systems arrange that with the process supervisor.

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
