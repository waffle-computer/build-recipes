import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { programThreadRuntime } from "../../../tools/family-runtime-helpers.ts"
import {
  isStaticLibrary,
  NATIVE_TARGET,
  readStaticLibraryLock,
  STATIC_LIBRARY,
  type StaticLibrary,
  type StaticLibraryTarget,
} from "../../../tools/static-libraries.ts"
import {
  guestTestDirectory,
  type GuestRun,
  type LibraryTest,
  type LibraryTestContext,
} from "../scripts/recipe.ts"
import { repoRoot } from "../scripts/paths.ts"
import { buildConsumer, ensureStaticLibraries, loadRecipe } from "../scripts/static-libs.ts"
import { BUILT_STORE, builtTestsDir } from "./built-library.ts"
import { hangCaps } from "./hang-cap.ts"
import { LIBRARY_TEST_PART, loadLibraryTests } from "./library-tests.ts"

const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
/** Upstream tests expect the PATH every login shell sets: OpenColorIO's read it back. */
const GUEST_ENVIRONMENT = { PATH: "/usr/local/bin:/usr/bin:/bin" } as const
const EXECUTABLE_MODE = 0o755
const decoder = new TextDecoder()

/** STATIC_LIBS_ONLY narrows to named libraries; CI's gates set it (scripts/test-static-libs.ts). */
function selectedLibraries(): readonly StaticLibrary[] {
  const only = process.env.STATIC_LIBS_ONLY
  if (only === undefined) return Object.values(STATIC_LIBRARY)
  const names = only.split(",")
  for (const name of names) assert.ok(isStaticLibrary(name), `Unknown static library: ${name}`)
  return names as StaticLibrary[]
}

interface TestPart {
  readonly title: string
  readonly test: LibraryTest
}

/** Each part of a library's tests, or the one that STATIC_LIBS_PART names. */
async function selectedParts(library: StaticLibrary): Promise<readonly TestPart[]> {
  const tests = await loadLibraryTests(library)
  if (tests.length === 1) return tests.map((only) => ({ title: "upstream tests", test: only }))
  const parts = tests.map((part, index) => ({
    title: `upstream tests, part ${index + 1} of ${tests.length},`,
    test: part,
  }))
  const only = process.env[LIBRARY_TEST_PART]
  if (only === undefined) return parts
  const selected = parts[Number(only) - 1]
  assert.ok(selected, `${library} has no test part ${only}`)
  return [selected]
}

/** Copy a host test tree into the guest; top-level `.wasm` files become executable programs. */
async function installTestTree(runtime: Runtime, hostDir: string, guestDir: string, top: boolean) {
  for (const entry of readdirSync(hostDir, { withFileTypes: true })) {
    const hostPath = join(hostDir, entry.name)
    if (entry.isDirectory()) {
      await runtime.filesystem.mkdirp(`${guestDir}/${entry.name}`)
      await installTestTree(runtime, hostPath, `${guestDir}/${entry.name}`, false)
      continue
    }
    const program = top && entry.name.endsWith(".wasm")
    const guestName = program ? entry.name.slice(0, -".wasm".length) : entry.name
    await runtime.filesystem.writeFile(
      `${guestDir}/${guestName}`,
      readFileSync(hostPath),
      program ? { mode: EXECUTABLE_MODE } : {},
    )
  }
}

interface GuestHost {
  readonly runtime: Runtime
  readonly directory: string
  readonly deadlineMs: number
}

async function runGuest(
  { runtime, directory, deadlineMs }: GuestHost,
  program: string,
  args: readonly string[],
  options: Parameters<LibraryTestContext["run"]>[2] = {},
): Promise<GuestRun> {
  const command = [program].concat(args).join(" ")
  const result = await runtime.run(`${directory}/${program}`, args, {
    cwd: options.cwd ?? directory,
    env: GUEST_ENVIRONMENT,
    stdin: options.stdin ?? "closed",
    stdout: { limitBytes: OUTPUT_LIMIT_BYTES },
    stderr: { limitBytes: OUTPUT_LIMIT_BYTES },
    deadlineMs,
  })
  const stderr = decoder.decode(result.stderr.bytes)
  assert.equal(
    result.stopRequested,
    undefined,
    `${command} was still running after ${deadlineMs} ms: ${stderr}`,
  )
  assert.equal(result.exit?.kind, "exited", `${command} did not exit: ${stderr}`)
  assert.equal(result.stdout.truncated, false, `${command} stdout truncated`)
  return { code: result.exit.code, stdout: result.stdout.bytes, stderr }
}

/** Build the recipe's consumer project against the store and install its guest programs. */
async function installConsumer(
  runtime: Runtime,
  library: StaticLibrary,
  closure: Awaited<ReturnType<typeof ensureStaticLibraries>>,
  directory: string,
) {
  const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), `${library}-consumer-`))
  try {
    await buildConsumer(library, closure, scratch)
    await installTestTree(runtime, scratch, directory, true)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

interface LibraryUnderTest {
  readonly testsDir: string
  /** The library and its dependencies, unless another job built it. */
  readonly closure: Awaited<ReturnType<typeof ensureStaticLibraries>> | undefined
}

async function libraryUnderTest(
  library: StaticLibrary,
  target: StaticLibraryTarget,
): Promise<LibraryUnderTest> {
  const store = process.env[BUILT_STORE]
  if (store !== undefined) {
    return { testsDir: builtTestsDir(store, library, target), closure: undefined }
  }
  const closure = await ensureStaticLibraries([library], target)
  const installed = closure.get(library)
  assert.ok(installed, `${library} was not installed`)
  return { testsDir: installed.testsDir, closure }
}

async function runLibraryTests(
  library: StaticLibrary,
  target: StaticLibraryTarget,
  libraryTest: LibraryTest,
) {
  const { testsDir, closure } = await libraryUnderTest(library, target)
  const runtime = programThreadRuntime()
  const directory = guestTestDirectory(library)
  try {
    await runtime.filesystem.mkdirp(directory)
    await installTestTree(runtime, testsDir, directory, true)
    if ((await loadRecipe(library)).consumer) {
      assert.ok(closure, `${BUILT_STORE} is set, and ${library}'s consumer program must be built`)
      await installConsumer(runtime, library, closure, directory)
    }
    const host = { runtime, directory, deadlineMs: hangCaps(library).guestMs }
    const run: LibraryTestContext["run"] = (program, args, options) =>
      runGuest(host, program, args, options)
    const listTestFiles = (relativeDirectory: string) =>
      readdirSync(join(testsDir, relativeDirectory), { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .toSorted()
    await libraryTest({ runtime, target, directory, run, listTestFiles })
  } finally {
    await runtime.dispose()
  }
}

const lock = readStaticLibraryLock(repoRoot)

for (const library of selectedLibraries()) {
  const parts = await selectedParts(library)
  describe(library, () => {
    for (const target of lock[library].targets) {
      if (target === NATIVE_TARGET) continue
      for (const part of parts) {
        test(
          `${part.title} on the Waffle runtime (${target})`,
          () => runLibraryTests(library, target, part.test),
          hangCaps(library).testMs,
        )
      }
    }
  })
}
