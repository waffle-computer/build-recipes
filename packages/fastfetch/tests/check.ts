import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { Runtime } from "@waffle-os/runtime"
import { root, upstream } from "../scripts/source.ts"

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

async function atWidth(runtime: Runtime, cols: number, args: readonly string[] = []) {
  const terminal = runtime.openTerminal({ cols, rows: 24 })
  const output = new Response(terminal.output).text()
  try {
    const { exit } = await runtime.spawn(command, args, { env, terminal }).result
    assert.equal(exit?.kind, "exited")
    assert.equal(exit.code, 0)
  } finally {
    terminal.close()
  }
  checkLayout(await output, cols, args.length > 0)
}

const wideColumns = 80
const phoneColumns = 36
const logoHash = "4893c77e0103b640b7ac1fbe8658da0376573e4d0733c57c866fb1d3008c05ab"

function checkLayout(output: string, cols: number, compact: boolean) {
  const profile = Bun.JSONC.parse(readFileSync(join(root, "config/config.jsonc"), "utf8"))
  const art = (profile as { logo: { source: string } }).logo.source
  assert.equal(createHash("sha256").update(art).digest("hex"), logoHash)
  const rows = output.replaceAll("\r", "").split("\n")
  const logo = art.trimEnd().split("\n")
  assert.equal(logo.length, 11)
  for (const [index, row] of logo.entries()) {
    assert.equal(stripVTControlCharacters(row).length, 21)
    assert.ok(rows[index + 1]?.includes("  " + row), `Changed logo row ${index}`)
  }
  const lines = rows.map((row) => stripVTControlCharacters(row).trimEnd())
  assert.equal(lines[0], "")
  assert.deepEqual(lines.slice(-2), ["", ""])
  for (const line of lines)
    assert(line.length < cols, `Line would wrap at ${cols} columns: ${line}`)

  const wide = cols === wideColumns
  const first = lines.findIndex((line) => line.includes("User  user"))
  if (wide) assert.equal(first, 4)
  else {
    // Auto placement moves the logo but leaves the four desktop spacers in the module list.
    const gap = compact ? 1 : 5
    assert.equal(first, 1 + logo.length + gap)
    assert(lines.slice(1 + logo.length, first).every((line) => !line))
  }
  const readings = lines.slice(first, first + 4).map((line) => (wide ? line.slice(23) : line))
  assert.deepEqual(readings.slice(0, 3), ["  User  user", "  OS    Waffle OS", "  Arch  wasm32"])
  assert.match(readings[3]!, /^  Up    (?:\d+d )?(?:\d+h )?\d+m(?: \d+s)?$/)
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
  for (const cols of [wideColumns, phoneColumns]) await atWidth(runtime, cols)
  await atWidth(runtime, phoneColumns, ["-s", "title:os:kernel:uptime:custom"])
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
