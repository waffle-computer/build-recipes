import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { programThreadRuntime } from "../../../tools/family-runtime-helpers.ts"
import {
  isStaticLibraryGroup,
  NATIVE_TARGET,
  readStaticLibraryLock,
  STATIC_LIBRARY,
  STATIC_LIBRARY_GROUPS,
  type StaticLibrary,
  type StaticLibraryTarget,
} from "../../../tools/static-libraries.ts"
import type { GuestRun, LibraryTest, LibraryTestContext } from "../scripts/recipe.ts"
import { repoRoot, staticLibsPackageRoot } from "../scripts/sources.ts"
import { ensureStaticLibraries, type InstalledStaticLibrary } from "../scripts/static-libs.ts"

const GUEST_ROOT = "/static-libs"
const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
const TEST_TIMEOUT_MS = 600_000
const EXECUTABLE_MODE = 0o755
const decoder = new TextDecoder()

function selectedLibraries(): readonly StaticLibrary[] {
  const group = process.env.STATIC_LIBS_GROUP
  if (group === undefined) return Object.values(STATIC_LIBRARY)
  assert.ok(isStaticLibraryGroup(group), `Unknown STATIC_LIBS_GROUP: ${group}`)
  return STATIC_LIBRARY_GROUPS[group]
}

async function loadTest(library: StaticLibrary): Promise<LibraryTest> {
  const url = pathToFileURL(resolve(staticLibsPackageRoot, "libraries", library, "test.ts"))
  return ((await import(url.href)) as { readonly default: LibraryTest }).default
}

async function installTestFiles(runtime: Runtime, installed: InstalledStaticLibrary, dir: string) {
  for (const name of readdirSync(installed.testsDir)) {
    const bytes = readFileSync(join(installed.testsDir, name))
    const program = name.endsWith(".wasm")
    const guestName = program ? name.slice(0, -".wasm".length) : name
    await runtime.filesystem.writeFile(
      `${dir}/${guestName}`,
      bytes,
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
    stdin: stdin ?? "closed",
    stdout: { limitBytes: OUTPUT_LIMIT_BYTES },
    stderr: { limitBytes: OUTPUT_LIMIT_BYTES },
  })
  const stderr = decoder.decode(result.stderr.bytes)
  assert.equal(result.exit?.kind, "exited", `${program} did not exit: ${stderr}`)
  assert.equal(result.stdout.truncated, false, `${program} stdout truncated`)
  return { code: result.exit.code, stdout: result.stdout.bytes, stderr }
}

async function runLibraryTests(library: StaticLibrary, target: StaticLibraryTarget) {
  const installed = (await ensureStaticLibraries([library], target)).get(library)
  assert.ok(installed, `${library} was not installed`)
  const runtime = programThreadRuntime()
  const directory = `${GUEST_ROOT}/${library}`
  try {
    await runtime.filesystem.mkdirp(directory)
    await installTestFiles(runtime, installed, directory)
    const run: LibraryTestContext["run"] = (program, args, options) =>
      runGuest(runtime, directory, program, args, options?.stdin)
    await (
      await loadTest(library)
    )({ runtime, directory, run })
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
