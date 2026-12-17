import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { programThreadRuntime } from "../../../tools/family-runtime-helpers.ts"
import {
  isStaticLibrary,
  isStaticLibraryGroup,
  NATIVE_TARGET,
  readStaticLibraryLock,
  STATIC_LIBRARY,
  STATIC_LIBRARY_GROUPS,
  type StaticLibrary,
  type StaticLibraryTarget,
} from "../../../tools/static-libraries.ts"
import {
  CONSUMER_PROGRAM,
  guestTestDirectory,
  type GuestRun,
  type LibraryTest,
  type LibraryTestContext,
} from "../scripts/recipe.ts"
import { repoRoot, staticLibsPackageRoot } from "../scripts/sources.ts"
import { buildConsumer, ensureStaticLibraries, loadRecipe } from "../scripts/static-libs.ts"

const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
/** Upstream tests expect the PATH every login shell sets: OpenColorIO's read it back. */
const GUEST_ENVIRONMENT = { PATH: "/usr/local/bin:/usr/bin:/bin" } as const
/** A hang cap, not a speed target: OpenEXR's upstream suite alone runs about 15 minutes. */
const TEST_TIMEOUT_MS = 2_400_000
const EXECUTABLE_MODE = 0o755
const decoder = new TextDecoder()

/** STATIC_LIBS_GROUP narrows to one CI group; STATIC_LIBS_ONLY to named libraries. */
function selectedLibraries(): readonly StaticLibrary[] {
  const only = process.env.STATIC_LIBS_ONLY
  if (only !== undefined) {
    const names = only.split(",")
    for (const name of names) assert.ok(isStaticLibrary(name), `Unknown static library: ${name}`)
    return names as StaticLibrary[]
  }
  const group = process.env.STATIC_LIBS_GROUP
  if (group === undefined) return Object.values(STATIC_LIBRARY)
  assert.ok(isStaticLibraryGroup(group), `Unknown STATIC_LIBS_GROUP: ${group}`)
  return STATIC_LIBRARY_GROUPS[group]
}

async function loadTest(library: StaticLibrary): Promise<LibraryTest> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "test.ts"))
  return ((await import(url.href)) as { readonly default: LibraryTest }).default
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

async function runGuest(
  runtime: Runtime,
  directory: string,
  program: string,
  args: readonly string[],
  stdin?: Uint8Array,
): Promise<GuestRun> {
  const result = await runtime.run(`${directory}/${program}`, args, {
    cwd: directory,
    env: GUEST_ENVIRONMENT,
    stdin: stdin ?? "closed",
    stdout: { limitBytes: OUTPUT_LIMIT_BYTES },
    stderr: { limitBytes: OUTPUT_LIMIT_BYTES },
  })
  const stderr = decoder.decode(result.stderr.bytes)
  assert.equal(result.exit?.kind, "exited", `${program} did not exit: ${stderr}`)
  assert.equal(result.stdout.truncated, false, `${program} stdout truncated`)
  return { code: result.exit.code, stdout: result.stdout.bytes, stderr }
}

/** Build the recipe's consumer project against the store and install it as a guest program. */
async function installConsumer(
  runtime: Runtime,
  library: StaticLibrary,
  closure: Awaited<ReturnType<typeof ensureStaticLibraries>>,
  directory: string,
) {
  const scratch = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), `${library}-consumer-`))
  try {
    const program = await buildConsumer(library, closure, scratch)
    await runtime.filesystem.writeFile(`${directory}/${CONSUMER_PROGRAM}`, readFileSync(program), {
      mode: EXECUTABLE_MODE,
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function runLibraryTests(library: StaticLibrary, target: StaticLibraryTarget) {
  const closure = await ensureStaticLibraries([library], target)
  const installed = closure.get(library)
  assert.ok(installed, `${library} was not installed`)
  const runtime = programThreadRuntime()
  const directory = guestTestDirectory(library)
  try {
    await runtime.filesystem.mkdirp(directory)
    await installTestTree(runtime, installed.testsDir, directory, true)
    if ((await loadRecipe(library)).consumer) {
      await installConsumer(runtime, library, closure, directory)
    }
    const run: LibraryTestContext["run"] = (program, args, options) =>
      runGuest(runtime, directory, program, args, options?.stdin)
    const listTestFiles = (relativeDirectory: string) =>
      readdirSync(join(installed.testsDir, relativeDirectory), { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .toSorted()
    await (
      await loadTest(library)
    )({ runtime, directory, run, listTestFiles })
  } finally {
    await runtime.dispose()
  }
}

const lock = readStaticLibraryLock(repoRoot)

for (const library of selectedLibraries()) {
  describe(library, () => {
    for (const target of lock[library].targets) {
      if (target === NATIVE_TARGET) continue
      test(
        `upstream tests on the Waffle runtime (${target})`,
        () => runLibraryTests(library, target),
        TEST_TIMEOUT_MS,
      )
    }
  })
}
