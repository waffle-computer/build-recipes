import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { createRuntime } from "@waffle-os/runtime"

// CMake's cross-compiling emulator for Blender's generators: ROOT -- PROGRAM ARGS...
const [root, separator, program, ...args] = process.argv.slice(2)
assert.ok(root && separator === "--" && program, "Usage: run-generator.ts ROOT -- PROGRAM ARGS...")

const CANNOT_START = 126
const PROGRAM_MODE = 0o755
/** A program does not run as root. */
const SHARED_FILE_MODE = 0o666
const SHARED_DIRECTORY_MODE = 0o777
const DEADLINE_MS = 10 * 60_000
/** What a generator reads or writes again in a directory. Compiled files lie beside it. */
const SOURCE = /\.(?:c|cc|h|hh|glsl|msl)$/

const runtime = createRuntime()
const files = runtime.filesystem
/** Every directory the program sees, and when each file in it was copied. */
const directories = new Set<string>()
const copied = new Map<string, number>()

async function shareDirectory(path: string): Promise<void> {
  if (directories.has(path)) return
  directories.add(path)
  await files.mkdirp(path)
  await files.chmod(path, SHARED_DIRECTORY_MODE)
}

async function copyIn(path: string, mode: number): Promise<void> {
  await shareDirectory(dirname(path))
  await files.writeFile(path, new Uint8Array(readFileSync(path)), { mode })
  const stat = await files.stat(path)
  assert.ok(stat, `${path} is missing after its copy`)
  copied.set(path, stat.mtime)
}

/** Copy the file or the directory's sources that an argument names. An output may not exist yet. */
async function copyArgument(path: string): Promise<void> {
  const found = statSync(path, { throwIfNoEntry: false })
  if (!found) return shareDirectory(dirname(path))
  if (found.isFile()) return copyIn(path, SHARED_FILE_MODE)
  await shareDirectory(path)
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isFile() && SOURCE.test(entry.name))
      await copyIn(join(path, entry.name), SHARED_FILE_MODE)
  }
}

/** Write back what the program wrote, also when the content is the same: Ninja compares times. */
async function copyOut(): Promise<void> {
  for (const path of await files.listFiles(root)) {
    const stat = await files.stat(path)
    if (!stat || stat.mtime === copied.get(path)) continue
    const bytes = await files.readFile(path)
    assert.ok(bytes, `${path} disappeared`)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
}

try {
  const guest = resolve(program)
  for (const argument of args) {
    if (argument.startsWith(root + sep)) await copyArgument(resolve(argument))
  }
  await copyIn(guest, PROGRAM_MODE)
  const { exit, stopRequested } = await runtime.run(guest, args, {
    cwd: "/",
    stdout: { limitBytes: 0, onChunk: (bytes) => void process.stdout.write(bytes) },
    stderr: { limitBytes: 0, onChunk: (bytes) => void process.stderr.write(bytes) },
    deadlineMs: DEADLINE_MS,
  })
  assert.ok(exit && !stopRequested, `${program} stopped: ${stopRequested}`)
  if (exit.status === null) console.error(`Cannot start ${program}: ${exit.error}`)
  process.exitCode = exit.status ?? CANNOT_START
  await copyOut()
} finally {
  await runtime.dispose()
}
