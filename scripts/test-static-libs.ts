import { resolve } from "node:path"
import type { FamilyBundleGateResult } from "../tools/family-bundle.ts"
import {
  isStaticLibraryGroup,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_PACKAGE_DIR,
  type StaticLibrary,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts"
import { testHangCapMs } from "../packages/static-libs/tests/hang-cap.ts"
import { REPO_ROOT, type GateCommand } from "./build-family-specs.ts"
import { runGate } from "./run-gate/run-gate.ts"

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
    hangCapMs: testHangCapMs(library) + GATE_MARGIN_MS,
  }
}

/** One gate per library, so a Bun crash retry repeats that library's tests and not the group's. */
export function staticLibraryGates(group: StaticLibraryGroup): readonly GateCommand[] {
  return STATIC_LIBRARY_GROUPS[group].map(libraryGate)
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

if (import.meta.main) {
  const group = process.argv[2]
  if (group === undefined || !isStaticLibraryGroup(group)) {
    throw new Error("usage: bun scripts/test-static-libs.ts <group>")
  }
  await runGates(staticLibraryGates(group))
}
