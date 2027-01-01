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
const uptimeFile = "/proc/uptime"
const decoder = new TextDecoder()

/** Fastfetch writes into pipes here, not to a terminal. */
async function run(runtime: Runtime, args: string[]) {
  const { exit, stdout, stderr } = await runtime.run(command, args, { env })
  assert.equal(decoder.decode(stderr.bytes), "")
  assert.equal(exit?.kind, "exited")
  assert.equal(exit.code, 0)
  assert.equal(stdout.truncated, false)
  return decoder.decode(stdout.bytes)
}

async function checkUnknownOption(runtime: Runtime) {
  const { exit, stdout, stderr } = await runtime.run(command, ["--no-such-option"], { env })
  assert.equal(decoder.decode(stderr.bytes), "Error: unknown option: --no-such-option\n")
  assert.equal(decoder.decode(stdout.bytes), "")
  assert.equal(exit?.kind, "exited")
  assert.notEqual(exit.code, 0)
}

/** In milliseconds, rounded as Fastfetch does it. */
async function guestUptime(runtime: Runtime) {
  const text = decoder.decode(await runtime.filesystem.readFile(uptimeFile))
  return Math.trunc(Number.parseFloat(text) * 1000)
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

function readLogo() {
  const profile = Bun.JSONC.parse(readFileSync(join(root, "config/config.jsonc"), "utf8"))
  const art = (profile as { logo: { source: string } }).logo.source
  assert.equal(createHash("sha256").update(art).digest("hex"), logoHash)
  const logo = art.trimEnd().split("\n")
  assert.equal(logo.length, 11)
  return logo
}

/** A pipe gets the logo in its colors beside readings without any. */
async function checkPipedOutput(runtime: Runtime) {
  const output = await run(runtime, [])
  checkLayout(output, wideColumns, false)
  const rows = output.split("\n")
  for (const [index, row] of readLogo().entries()) {
    const readings = rows[index + 1]!.split(row)[1]!
    assert(!readings.includes("\u001b"), `Escape code in a pipe: ${JSON.stringify(readings)}`)
  }
}

function checkLayout(output: string, cols: number, compact: boolean) {
  const logo = readLogo()
  const rows = output.replaceAll("\r", "").split("\n")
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
  await checkPipedOutput(runtime)
  await checkUnknownOption(runtime)
  const before = await guestUptime(runtime)
  const info = JSON.parse(await run(runtime, ["--config", "none", "--format", "json"]))
  const after = await guestUptime(runtime)
  assert.deepEqual(
    info.map((row: { type: string }) => row.type),
    ["Title", "OS", "Kernel", "Uptime"],
  )
  assert.equal(info[1].result.name, "Waffle OS")
  assert.equal(info[2].result.architecture, "wasm32")
  const { uptime } = info[3].result
  assert(Number.isFinite(uptime), `Uptime ${uptime} is not a number`)
  assert(before <= uptime && uptime <= after, `Uptime ${uptime} is not in ${before}..${after}`)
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
