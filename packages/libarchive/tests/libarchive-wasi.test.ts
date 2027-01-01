import { join } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { libarchiveCases } from "./acceptance.ts"

const family = FAMILY.LIBARCHIVE

test("the staged programs answer as on Linux", async () => {
  admitProgramArtifacts(root, { family, requireCompanions: true, requireWasiLibcNotice: true })
  const programs = loadStagedProgramPackage({
    name: family,
    distDir: join(root, "dist"),
    programs: artifacts.programs,
  })
  const runtime = createRuntime()
  try {
    await runFamilyAcceptance({ runtime, packages: [programs], cases: libarchiveCases })
  } finally {
    await runtime.dispose()
  }
}, 180_000)
