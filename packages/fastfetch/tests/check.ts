import assert from "node:assert/strict"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { Runtime } from "@waffle-os/runtime"
import { upstream } from "../scripts/source.ts"

const command = "/usr/bin/fastfetch"
const env = { HOME: "/home/user", TERM: "xterm-256color" }
const release = "/etc/os-release"
const decoder = new TextDecoder()

async function run(runtime: Runtime, args: string[]) {
  const { exit, stdout, stderr } = await runtime.run(command, args, { env })
  assert.equal(decoder.decode(stderr.bytes), "")
  assert.equal(exit?.kind, "exited")
  assert.equal(exit.code, 0)
  assert.equal(stdout.truncated, false)
  return decoder.decode(stdout.bytes)
}

async function atWidth(runtime: Runtime, cols: number) {
  const terminal = runtime.openTerminal({ cols, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const { exit } = await runtime.spawn(command, [], { env, terminal }).result
    assert.equal(exit?.kind, "exited")
    assert.equal(exit.code, 0)
  } finally {
    terminal.close()
  }
  const raw = await output
  assert.ok(raw.includes("\x1b[38;2;245;174;69m"), "Missing amber logo color")
  const lines = stripVTControlCharacters(raw)
    .replaceAll("\r", "")
    .split("\n")
    .map((line) => line.trimEnd())
  assert.deepEqual(lines.slice(0, 4), [
    "",
    "   .--------.   User  user",
    "  | [] [] [] |  OS    Waffle OS",
    "  | [] [] [] |  Arch  wasm32",
  ])
  assert.match(lines[4]!, /^   '--------'   Up    (?:\d+d )?(?:\d+h )?\d+m(?: \d+s)?$/)
  assert.deepEqual(lines.slice(5), ["", ""])
  for (const line of lines)
    assert(line.length < cols, `Line would wrap at ${cols} columns: ${line}`)
}

export async function checkFastfetch(runtime: Runtime) {
  await runtime.filesystem.mkdirp(env.HOME)
  assert.equal(await run(runtime, ["--version-raw"]), upstream.version + "\n")
  assert.match(await run(runtime, ["--help"]), /--config/)
  assert.doesNotMatch(await run(runtime, []), /OS  |Unknown|\(none\)/)
  await runtime.filesystem.writeFile(
    release,
    'NAME="Waffle OS"\nID=waffle\nVERSION_ID="programs-v0.0.43"\n',
  )
  for (const cols of [80, 36]) await atWidth(runtime, cols)
  const info = JSON.parse(await run(runtime, ["--config", "none", "--format", "json"]))
  assert.deepEqual(
    info.map((row: { type: string }) => row.type),
    ["Title", "OS", "Kernel", "Uptime"],
  )
  assert.equal(info[1].result.name, "Waffle OS")
  assert.equal(info[2].result.architecture, "wasm32")
  assert(Number.isFinite(info[3].result.uptime))
  await runtime.filesystem.writeFile(release, 'NAME="Test guest"\nID=test\n')
  assert.match(await run(runtime, []), /Test guest/)
  const dir = join(env.HOME, ".config/fastfetch")
  await runtime.filesystem.mkdirp(dir)
  await runtime.filesystem.writeFile(
    join(dir, "config.jsonc"),
    '{"logo":null,"modules":[{"type":"os","format":"{name}"}]}',
  )
  assert.equal(await run(runtime, []), "OS: Test guest\n")
}
