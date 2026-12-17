import { basename, resolve } from "node:path"
import { SHARDED_LIBRARY_TEST_FILES } from "../packages/static-libs/tests/sharded-libraries.ts"
import type { FamilyBundleGateResult } from "../tools/family-bundle.ts"
import {
  isStaticLibraryGroup,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_PACKAGE_DIR,
  type StaticLibrary,
  type StaticLibraryGroup,
} from "../tools/static-libraries.ts"
import { REPO_ROOT, type GateCommand } from "./build-family-specs.ts"
import { runGate } from "./run-gate/run-gate.ts"

const WASI_TEST_FILE = "tests/static-libs-wasi.test.ts"
const PACKAGE_DIR = resolve(REPO_ROOT, STATIC_LIBS_PACKAGE_DIR)

function testFileGate(name: string, file: string, env: GateCommand["env"]): GateCommand {
  return {
    name: `static-libs:test:wasi:${name}`,
    command: "bun",
    args: ["test", file],
    cwd: PACKAGE_DIR,
    env,
  }
}

function libraryGates(library: StaticLibrary): readonly GateCommand[] {
  const shards = SHARDED_LIBRARY_TEST_FILES[library] ?? []
  const whole = testFileGate(library, WASI_TEST_FILE, { STATIC_LIBS_ONLY: library })
  return [whole].concat(
    shards.map((file) => testFileGate(`${library}:${basename(file, ".test.ts")}`, file, {})),
  )
}

/**
 * One gate per library and per shard of a sharded library, so a Bun crash retry repeats only that
 * gate's tests and not the group's.
 */
export function staticLibraryGates(group: StaticLibraryGroup): readonly GateCommand[] {
  return STATIC_LIBRARY_GROUPS[group].flatMap(libraryGates)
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
