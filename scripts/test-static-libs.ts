import { resolve } from "node:path"
import type { FamilyBundleGateResult } from "../tools/family-bundle.ts"
import {
  isStaticLibraryGroup,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_PACKAGE_DIR,
  type StaticLibrary,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts"
import { hangCaps } from "../packages/static-libs/tests/hang-cap.ts"
import { REPO_ROOT, type GateCommand } from "./build-family-specs.ts"
import { LIBRARY_TEST_PART, loadLibraryTests } from "../packages/static-libs/tests/library-tests.ts"
import { runGate } from "./run-gate/run-gate.ts"
import { SEPARATE_LIBRARY_TESTS } from "./separate-library-tests.ts"

const WASI_TEST_FILE = "tests/static-libs-wasi.test.ts"
/** Lets a test that can still report its own timeout do so first. */
const GATE_MARGIN_MS = 120_000

function libraryGate(library: StaticLibrary): GateCommand {
  return {
    name: `static-libs:test:wasi:${library}`,
    command: "bun",
    args: ["test", WASI_TEST_FILE],
    cwd: resolve(REPO_ROOT, STATIC_LIBS_PACKAGE_DIR),
    env: { STATIC_LIBS_ONLY: library },
    hangCapMs: hangCaps(library).testMs + GATE_MARGIN_MS,
  }
}

export async function libraryGates(library: StaticLibrary): Promise<readonly GateCommand[]> {
  const gate = libraryGate(library)
  const tests = await loadLibraryTests(library)
  if (tests.length === 1) return [gate]
  return tests.map((_, index) => ({
    ...gate,
    name: `${gate.name}:${index + 1}`,
    env: { ...gate.env, [LIBRARY_TEST_PART]: String(index + 1) },
  }))
}

/**
 * One gate per library or part of one, so a Bun crash retry repeats no more than that. The library
 * whose parts have jobs of their own is left out.
 */
export async function staticLibraryGates(
  group: StaticLibraryGroup,
): Promise<readonly GateCommand[]> {
  const libraries = STATIC_LIBRARY_GROUPS[group].filter(
    (library) => library !== SEPARATE_LIBRARY_TESTS.library,
  )
  return (await Promise.all(libraries.map(libraryGates))).flat()
}

/** The gate of one job of the separate tests: one part, counted from 1. */
export async function separateTestGate(part: string): Promise<GateCommand> {
  const gates = await libraryGates(SEPARATE_LIBRARY_TESTS.library)
  const gate = gates.find(({ env }) => env?.[LIBRARY_TEST_PART] === part)
  if (gate === undefined) throw new Error(`${SEPARATE_LIBRARY_TESTS.library} has no part ${part}`)
  return gate
}

/** Runs every gate, so one library's failure does not hide another's. */
async function runGates(steps: readonly GateCommand[]): Promise<void> {
  const gates: FamilyBundleGateResult[] = []
  const failures: unknown[] = []
  for (const step of steps) {
    await runGate(step, gates).catch((error: unknown) => failures.push(error))
  }
  if (failures.length > 0) throw new AggregateError(failures, "Static library gates failed")
}

const USAGE = `usage: bun scripts/test-static-libs.ts <group> | ${SEPARATE_LIBRARY_TESTS.library} <part>`

async function selectedGates(name = "", part?: string): Promise<readonly GateCommand[]> {
  if (name === SEPARATE_LIBRARY_TESTS.library && part !== undefined) {
    return [await separateTestGate(part)]
  }
  if (!isStaticLibraryGroup(name) || part !== undefined) throw new Error(USAGE)
  return staticLibraryGates(name)
}

if (import.meta.main) {
  const [name, part] = process.argv.slice(2)
  await runGates(await selectedGates(name, part))
}
