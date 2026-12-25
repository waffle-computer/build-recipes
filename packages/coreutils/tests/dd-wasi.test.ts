import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { installPrograms, type PreparedReceipt } from "@waffle-os/runtime/programs"
import { validatePreparedProgram } from "@waffle-os/runtime/tooling"
import { nativeOracleEnvironment, sha256 } from "../../../tools/native-program-oracle.ts"
import {
  DdDestination,
  ddInputs,
  ddOutput,
  ddRecording,
  ddSummary,
  type DdCase,
  type DdObservation,
} from "./helpers/dd-cases.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const packageRoot = resolve(import.meta.dirname, "..")
const directory = "/workspace/dd"
const output = `${directory}/${ddOutput}`
const decoder = new TextDecoder()
type Recorded = DdCase & DdObservation

function loadPreparedReceipt(name: string): PreparedReceipt {
  const wasmBytes = readFileSync(resolve(packageRoot, "dist", `${name}.wasm`))
  const derivation: unknown = JSON.parse(
    readFileSync(resolve(packageRoot, "dist", `${name}-program.json`), "utf8"),
  )
  return validatePreparedProgram(derivation, wasmBytes).receipt
}

async function copy(runtime: Runtime, recorded: Recorded, input: string | Uint8Array) {
  await runtime.filesystem.remove(output)
  const pipe = recorded.piped ? new TransformStream<Uint8Array, Uint8Array>() : undefined
  const command = runtime.spawn("/usr/bin/dd", recorded.args, {
    cwd: directory,
    env: nativeOracleEnvironment,
    stdin: pipe?.readable ?? "closed",
    stdout: { limitBytes: recorded.outputBytes + 1 },
  })
  if (pipe) {
    const writer = pipe.writable.getWriter()
    await writer.write(typeof input === "string" ? new TextEncoder().encode(input) : input)
    await writer.close()
  }
  const result = await command.result
  const stderr = decoder.decode(result.stderr.bytes)
  assert.equal(result.exit?.kind, "exited", stderr)
  assert.equal(result.exit.code, recorded.status, stderr)
  assert.equal(result.stdout.truncated, false)
  assert.equal(result.stderr.truncated, false)
  const bytes =
    recorded.destination === DdDestination.Stdout
      ? result.stdout.bytes
      : await runtime.filesystem.readFile(output, { maxBytes: recorded.outputBytes + 1 })
  assert.ok(bytes, recorded.name)
  assert.equal(bytes.length, recorded.outputBytes, recorded.name)
  assert.equal(sha256(bytes), recorded.outputSha256, recorded.name)
  // Only the progress thread prints these final counts. Upstream joins it before returning.
  assert.deepEqual(ddSummary(stderr), recorded.summary, recorded.name)
}

test("threaded uutils dd writes native bytes and joins its progress thread", async () => {
  const runtime = createRuntime()
  try {
    const coreutils = loadCoreutilsPrograms({ only: ["dd"] })
    await installPrograms(runtime, [coreutils.pick("dd")])
    const inputs = ddInputs()
    await runtime.filesystem.mkdirp(directory)
    for (const [name, content] of Object.entries(inputs)) {
      await runtime.filesystem.writeFile(`${directory}/${name}`, content)
    }
    for (const recorded of ddRecording().cases) {
      await copy(runtime, recorded, inputs[recorded.input])
    }
  } finally {
    await runtime.dispose()
  }
}, 120_000)

test("filesystem-loaded dd copies concurrently with cancellation and ls sees executable files", async () => {
  const dd = loadPreparedReceipt("dd")
  const ls = loadPreparedReceipt("ls")
  const runtime = createRuntime({
    preparedReceipts: [dd, ls],
  })
  try {
    const fs = runtime.filesystem
    const executable = { mode: 0o755 }
    const payload = "threaded copy\n"
    await fs.writeFile("/input", payload)
    const image = await Bun.file(resolve(packageRoot, "dist/dd.wasm")).bytes()
    for (const path of ["/dd", "/copy"]) {
      await fs.writeFile(path, image, executable)
      const [first, second, third] = [
        runtime.spawn(path, ["if=/input"]),
        runtime.spawn(path, ["if=/input"]),
        runtime.spawn(path, ["if=/input"]),
      ]
      await first.kill()
      const [, res2, res3] = await Promise.all([first.result, second.result, third.result])
      for (const result of [res2, res3]) {
        assert.equal(result.exit?.kind, "exited")
        assert.equal(result.exit?.code, 0)
        assert.equal(decoder.decode(result.stdout.bytes), payload)
      }
    }
    const listing = await Bun.file(resolve(packageRoot, "dist/ls.wasm")).bytes()
    await fs.writeFile("/ls", listing, executable)
    const coreutils = loadCoreutilsPrograms({ only: ["ls"] })
    await installPrograms(runtime, [coreutils.pick("ls")])
    for (const path of ["/ls", "/usr/bin/ls"]) {
      const result = await runtime.run(path, ["-1", "/copy", "/dd"])
      assert.equal(result.exit?.code, 0, decoder.decode(result.stderr.bytes))
      assert.equal(decoder.decode(result.stdout.bytes), "/copy\n/dd\n")
    }
  } finally {
    await runtime.dispose()
  }
}, 120_000)
