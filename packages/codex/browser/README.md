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

For outbound access, mount `relayRoutes` from `@waffle-os/codex-browser/server` on the public origin. Give its config and the same secret to the relay. Serve your own files when `handle` returns null. Pass its websocket handler to Bun. Use `codexNetwork(location.origin)` as network egress. Dispose the client and routes on shutdown.
