import { resolve } from "node:path"
import type { FamilyBundleGateResult } from "../tools/family-bundle.ts"
import {
  isStaticLibraryGroup,
  STATIC_LIBRARY_GROUP,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_PACKAGE_DIR,
  type StaticLibrary,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts"
import { hangCaps } from "../packages/static-libs/tests/hang-cap.ts"
import { REPO_ROOT, type GateCommand } from "./build-family-specs.ts"
import { LIBRARY_TEST_PART, loadLibraryTests } from "../packages/static-libs/tests/library-tests.ts"
import { defaultGateRunnerOptions, runGate } from "./run-gate/run-gate.ts"

const WASI_TEST_FILE = "tests/static-libs-wasi.test.ts"
/** Lets a test that can still report its own timeout do so first. */
const GATE_MARGIN_MS = 120_000

/**
 * How many gates of a group run at once: one, unless the group is named here. The image group's
 * take 25 minutes one after another, nearly all of it in the four parts of OpenEXR, and most of
 * those programs keep one CPU busy. The hosted runners have four. oneTBB's use every CPU.
 */
const GATES_AT_ONCE: Readonly<Partial<Record<StaticLibraryGroup, number>>> = {
  [STATIC_LIBRARY_GROUP.IMAGE]: 4,
}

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

async function libraryGates(library: StaticLibrary): Promise<readonly GateCommand[]> {
  const gate = libraryGate(library)
  const tests = await loadLibraryTests(library)
  if (tests.length === 1) return [gate]
  return tests.map((_, index) => ({
    ...gate,
    name: `${gate.name}:${index + 1}`,
    env: { ...gate.env, [LIBRARY_TEST_PART]: String(index + 1) },
  }))
}

/** One gate per library or part of one, so a Bun crash retry repeats no more than that. */
export async function staticLibraryGates(
  group: StaticLibraryGroup,
): Promise<readonly GateCommand[]> {
  return (await Promise.all(STATIC_LIBRARY_GROUPS[group].map(libraryGates))).flat()
}

/** The gates that may take longest start first, so none of them is left to run alone at the end. */
function longestFirst(steps: readonly GateCommand[]): readonly GateCommand[] {
  return steps.toSorted((left, right) => (right.hangCapMs ?? 0) - (left.hangCapMs ?? 0))
}

/** Runs every gate, `atOnce` at a time, so one library's failure does not hide another's. */
export async function runGates(
  steps: readonly GateCommand[],
  atOnce: number,
  options = defaultGateRunnerOptions,
): Promise<readonly FamilyBundleGateResult[]> {
  const gates: FamilyBundleGateResult[] = []
  const failures: unknown[] = []
  const waiting = longestFirst(steps).values()
  const labelled = { ...options, labelOutput: atOnce > 1 }
  // The workers share one iterator, so each gate goes to the first that is free.
  const work = async () => {
    for (const step of waiting) {
      await runGate(step, gates, labelled).catch((error: unknown) => failures.push(error))
    }
  }
  await Promise.all(Array.from({ length: atOnce }, work))
  if (failures.length > 0) throw new AggregateError(failures, "Static library gates failed")
  return gates
}

if (import.meta.main) {
  const group = process.argv[2]
  if (group === undefined || !isStaticLibraryGroup(group)) {
    throw new Error("usage: bun scripts/test-static-libs.ts <group>")
  }
  await runGates(await staticLibraryGates(group), GATES_AT_ONCE[group] ?? 1)
}
