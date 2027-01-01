import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { setDefaultTimeout, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import {
  PROGRAM_MAX_MEMORY_BYTES,
  stripWasmNames,
  verifyWasiGuest,
} from "@waffle-os/runtime/tooling"
import { verifyPythonProducerReceipt } from "../../../tools/payloads/python-descriptor.ts"
import { STATIC_LIBRARY, readStaticLibraryLock } from "../../../tools/static-libraries.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { LIBPYTHON_TARGET, libpythonToolchain, readLibpython } from "../scripts/libpython.ts"
import { archiveName, fromReleaseStdlibDescriptor } from "../scripts/stdlib.ts"
import { createPythonPayload } from "../src/python-payload.ts"
import { sqlitePatternsCase } from "./sqlite-case.ts"

const packageRoot = resolve(import.meta.dirname, "..")
const repositoryRoot = resolve(packageRoot, "../..")
const distDir = resolve(packageRoot, "dist")
const smokeSource = resolve(packageRoot, "tests/embedding/smoke.c")
const smokePath = "/usr/bin/python-embedding-smoke"
const PYTHON_THREADS = 2
const C_THREADS = 2
/** CPython's prefix for its bundled expat, so a program can also link its own. */
const EXPAT_PREFIX = "PyExpat_"
const decoder = new TextDecoder()

// Finding libpython measures the toolchain, which takes seconds on a busy machine.
setDefaultTimeout(180_000)

function linkSmoke(): Uint8Array {
  const libpython = readLibpython()
  const config = libpythonToolchain()
  const scratch = mkdtempSync(resolve(packageRoot, ".build/embedding-smoke-"))
  try {
    const output = resolve(scratch, "smoke.wasm")
    // CPython's own link order: Waffle's profile objects precede the emulated getpid archive.
    const args = [`--target=${LIBPYTHON_TARGET}`, `--sysroot=${config.sysroot}`, "-O2"]
      .concat(config.cFlags, [`-I${libpython.includeDir}`, smokeSource, "-o", output])
      .concat(libpython.receipt.ldflags, [`-Wl,--max-memory=${PROGRAM_MAX_MEMORY_BYTES}`])
      .concat(config.cLinkFlags, libpython.libraries)
    execFileSync(config.linker, args, { stdio: "inherit" })
    verifyWasiGuest(output, { sdk: config.sdk, profile: "shared", target: LIBPYTHON_TARGET })
    return readFileSync(output)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function stdlibPayload() {
  const producer = readFileSync(resolve(distDir, "python-build.json"))
  const { descriptor } = verifyPythonProducerReceipt(distDir, producer)
  return {
    descriptor: fromReleaseStdlibDescriptor(descriptor),
    archive: new Uint8Array(readFileSync(resolve(distDir, archiveName))),
  }
}

/**
 * Runs the script in a second thread, whose stack is its own. The flush puts its lines before those
 * that the C program prints.
 */
const SQLITE_THREAD_SCRIPT = `import threading
thread = threading.Thread(target=exec, args=(${JSON.stringify(sqlitePatternsCase.script)}, {}))
thread.start()
thread.join()
print("joined", flush=True)
`

/** The DB-API level of a build whose threads may share connections. */
const SQLITE_SERIALIZED = 3

test("every symbol of the bundled expat has CPython's prefix", () => {
  const { sdk } = libpythonToolchain()
  const archive = readLibpython().libraries.find((library) => library.endsWith("/libexpat.a"))
  assert.ok(archive, "libpython installs its expat archive")
  const symbols = execFileSync(
    resolve(sdk, "bin/llvm-nm"),
    ["--defined-only", "--extern-only", "--format=just-symbols", archive],
    { encoding: "utf8" },
  )
  const names = symbols.split("\n").filter((name) => name !== "" && !name.endsWith(":"))
  assert.ok(names.length > 0, "the archive exports symbols")
  assert.deepEqual(
    names.filter((name) => !name.startsWith(EXPAT_PREFIX)),
    [],
  )
})

test("threaded libpython embeds CPython with real threads on the Waffle runtime", async () => {
  const raw = linkSmoke()
  const prepared = await withPinnedProgramPreparation((prepare) =>
    prepare("libpython-smoke").prepare(stripWasmNames(raw)),
  )
  const stdlib = stdlibPayload()
  const runtime = createRuntime()
  const payload = createPythonPayload(runtime, stdlib.descriptor, { archive: stdlib.archive })
  let installation: Awaited<ReturnType<typeof installPrograms>> | undefined
  try {
    const pkg = defineProgramPackage({
      name: "python-embedding-smoke",
      programs: [
        {
          path: smokePath,
          prepared: prepared.operation.receipt,
          source: () => payload.load(async () => new Uint8Array(prepared.bytes)),
        },
      ],
    })
    installation = await installPrograms(runtime, [pkg])
    const run = await runtime.run(smokePath, [], { deadlineMs: 60_000 })
    const stderr = decoder.decode(run.stderr.bytes)
    assert.equal(run.exit?.kind, "exited", stderr)
    assert.equal(run.exit.code, 0, stderr)
    assert.equal(stderr, "")
    const [report, cReport] = decoder.decode(run.stdout.bytes).trimEnd().split("\n")
    assert.ok(report && cReport, "smoke printed both reports")
    const result = JSON.parse(report)
    assert.equal(result.version, "3.15.2")
    assert.equal(result.gil, true)
    assert.equal(result.threads, PYTHON_THREADS)
    assert.equal(result.alive, 0)
    assert.ok(result.opnames.includes("LOAD_COMMON_CONSTANT"), String(result.opnames))
    assert.deepEqual(result.driver, ["x", ""])
    assert.equal(result.decimal, "0.125")
    assert.equal(result.sha256, "5fab5f43d0b2f975")
    assert.equal(result.gzip, true)
    const pins = readStaticLibraryLock(repositoryRoot)
    assert.equal(result.zlib, pins[STATIC_LIBRARY.ZLIB].version)
    assert.equal(result.bz2, true)
    assert.deepEqual(result.sqlite, [pins[STATIC_LIBRARY.SQLITE].version, SQLITE_SERIALIZED])
    // A program that leaves out waffle-locks.o cannot open the file.
    assert.equal(result.database, 7)
    assert.equal(result.counter, "a")
    assert.equal(result.re, "a<1>b<22>")
    assert.deepEqual(result.platform, ["wasi", "wasm32-wasi"])
    assert.deepEqual(JSON.parse(cReport), { cThreads: C_THREADS })

    const patterns = await runtime.run(smokePath, [SQLITE_THREAD_SCRIPT], { deadlineMs: 60_000 })
    assert.equal(decoder.decode(patterns.stderr.bytes), "")
    assert.equal(
      decoder.decode(patterns.stdout.bytes),
      `${sqlitePatternsCase.stdout}joined\n{"cThreads": ${C_THREADS}}\n`,
    )
    assert.deepEqual(patterns.exit, run.exit)
  } finally {
    await installation?.dispose()
    await payload.dispose()
    await runtime.dispose()
  }
})
