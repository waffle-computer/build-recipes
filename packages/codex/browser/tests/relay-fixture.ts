// A fake relay with the real startup protocol. Write only observations to the test folder.
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

const mode = basename(import.meta.path)
const config = process.argv.at(-1)!
const input = readFileSync(config, "utf8")
const secret = process.env.WAFFLE_RELAY_TOKEN_SECRET
const privateToOwner = (file: string) => (statSync(file).mode & 0o077) === 0
const settings = JSON.parse(input)
const safe = Boolean(
  secret &&
  secret.length >= 32 &&
  !input.includes(secret) &&
  !process.argv.some((arg) => arg.includes(secret)),
)
const observations = {
  safe,
  private: privateToOwner(config) && privateToOwner(dirname(config)),
  pid: process.pid,
  dir: dirname(config),
  listen: settings.listen,
  destinations: settings.tcp.destinations,
}
const report = (port: number, checked: boolean) =>
  writeFileSync(
    join(import.meta.dirname, mode + ".json"),
    JSON.stringify({ ...observations, port, checked }),
  )
if (mode === "exit.ts") {
  report(0, false)
  process.exit(1)
}
if (mode === "stubborn.ts") process.on("SIGTERM", () => {})
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/end") process.exit(7)
    if (new URL(request.url).pathname !== "/readyz") return new Response(null, { status: 404 })
    report(server.port!, true)
    return Response.json({ ok: mode !== "refuse.ts" })
  },
})
report(server.port!, false)
if (mode !== "silent.ts") {
  process.stdout.write('{"event":"rea')
  setImmediate(() =>
    process.stdout.write('dy","listen":{"host":"127.0.0.1","port":' + server.port + "}}\n"),
  )
}
