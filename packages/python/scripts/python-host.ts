import assert from "node:assert/strict"
import { resolve } from "node:path"
import { createRuntime } from "@waffle-os/runtime"
import { nodeWorkers, waitStatus } from "@waffle-os/runtime/adapter/node"
import { PYTHON_ARGV0 } from "../src/stdlib-tar.ts"

// Platforms/WASI supplies an absolute path from python.sh and a relative one from make.
const [checkout, argv0, program, ...args] = process.argv.slice(2)
assert.ok(checkout && program, "Expected the CPython checkout, argv0 and interpreter path")
assert.equal(argv0, PYTHON_ARGV0)
assert.equal(resolve(program), checkout + argv0)

const mount = "/checkout"
const workers = nodeWorkers()
const runtime = createRuntime({
  workers,
  mounts: [
    { type: "tmpfs", at: "/" },
    { type: "host", at: mount, hostPath: checkout, readOnly: true },
  ],
})
try {
  const { exit, stopRequested } = await runtime.run(mount + argv0, args, {
    cwd: "/",
    env: { PYTHONDONTWRITEBYTECODE: "1" },
    stdout: { limitBytes: 0, onChunk: (bytes) => void process.stdout.write(bytes) },
    stderr: { limitBytes: 0, onChunk: (bytes) => void process.stderr.write(bytes) },
    deadlineMs: 60_000,
  })
  assert.ok(exit && !stopRequested, `CPython stopped during the build: ${stopRequested}`)
  if (exit.status === null) console.error(`Cannot start ${argv0}: ${exit.error}`)
  process.exitCode = waitStatus(exit)
} finally {
  await runtime.dispose()
  await workers.exited()
}
