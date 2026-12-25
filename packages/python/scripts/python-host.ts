import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { createRuntime } from "@waffle-os/runtime"
import { BUILD_PREFIX } from "../src/stdlib-tar.ts"

// Platforms/WASI supplies an absolute path from python.sh and a relative one from make.
const [checkout, argv0, program, ...args] = process.argv.slice(2)
assert.ok(checkout && program, "Expected the CPython checkout, argv0 and interpreter path")
assert.equal(argv0, `/${BUILD_PREFIX}/python.wasm`)
assert.equal(resolve(program), checkout + argv0)

/** What the interpreter reads: itself, the library, and the files that the build has generated beside it. */
const TREES = [dirname(argv0), "/Lib"]
const READ = /\.(?:py|json|txt|wasm)$/

const runtime = createRuntime()

/** The guest gets a copy, so a run cannot change the build. */
async function copyTree(tree: string): Promise<void> {
  const entries = readdirSync(checkout + tree, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile() || !READ.test(entry.name)) continue
    const host = resolve(entry.parentPath, entry.name)
    const guest = host.slice(resolve(checkout!).length)
    await runtime.filesystem.mkdirp(dirname(guest))
    const mode = guest === argv0 ? 0o755 : 0o644
    await runtime.filesystem.writeFile(guest, new Uint8Array(readFileSync(host)), { mode })
  }
}

try {
  for (const tree of TREES) await copyTree(tree)
  // CPython's checks write in the working directory, and a program does not run as root.
  await runtime.filesystem.chmod("/", 0o777)
  const { exit, stopRequested } = await runtime.run(argv0, args, {
    cwd: "/",
    env: { PYTHONDONTWRITEBYTECODE: "1" },
    stdout: { limitBytes: 0, onChunk: (bytes) => void process.stdout.write(bytes) },
    stderr: { limitBytes: 0, onChunk: (bytes) => void process.stderr.write(bytes) },
    deadlineMs: 60_000,
  })
  assert.ok(exit && !stopRequested, `CPython stopped during the build: ${stopRequested}`)
  if (exit.status === null) console.error(`Cannot start ${argv0}: ${exit.error}`)
  process.exitCode = exit.status ?? 126
} finally {
  await runtime.dispose()
}
