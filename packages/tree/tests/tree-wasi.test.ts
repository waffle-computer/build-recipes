import { join } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { treeAcceptanceCases } from "./acceptance.ts"

const family = FAMILY.TREE

test("the staged program answers as on Linux", async () => {
  admitProgramArtifacts(root, { family, requireCompanions: true, requireWasiLibcNotice: true })
  const tree = loadStagedProgramPackage({
    name: family,
    distDir: join(root, "dist"),
    programs: artifacts.programs,
  })
  const runtime = createRuntime()
  try {
    await runFamilyAcceptance({ runtime, packages: [tree], cases: treeAcceptanceCases })
  } finally {
    await runtime.dispose()
  }
}, 180_000)
