import assert from "node:assert/strict"
import { resolve } from "node:path"
import { createRuntime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import {
  loadStagedProgramPackage,
  RUNTIME_WORKER,
  runtimeWorkerUrl,
} from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/findutils")
const workerUrl = runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1)

function loadAdmittedFindutils(): ProgramPackage {
  admitProgramArtifacts(packageRoot, { family: "findutils", requireCompanions: true })
  return loadStagedProgramPackage({
    name: "findutils-staged",
    distDir: resolve(packageRoot, "dist"),
    programs: [
      { id: "find", path: "/usr/bin/find", aliases: ["/bin/find"] },
      { id: "xargs", path: "/usr/bin/xargs", aliases: ["/bin/xargs"] },
    ],
  })
}

/**
 * Runs `verify` against admitted staged find and xargs, plus `extra` packages, on a memory-backed runtime.
 */
export async function withPackedFindutils(
  _label: string,
  verify: (session: FamilyAcceptanceSession) => Promise<void>,
  extra: readonly ProgramPackage[] = [],
): Promise<void> {
  const runtime = createRuntime({
    workers: { fs: runtimeWorkerUrl(RUNTIME_WORKER.FS) },
    filesystem: {
      storage: "memory",
    },
  })
  try {
    const packages = [loadAdmittedFindutils()].concat(extra)
    await withProgramAcceptance({ runtime, workerUrl, packages }, verify)
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}
