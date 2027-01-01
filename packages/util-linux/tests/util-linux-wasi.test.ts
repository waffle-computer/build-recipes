import { test } from "bun:test"
import { join } from "node:path"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { utilLinuxAcceptanceCases } from "../../../tools/browser/util-linux-acceptance.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"

const family = FAMILY.UTIL_LINUX

test("column and rev answer as on Linux", async () => {
  admitProgramArtifacts(root, { family, requireCompanions: true, requireWasiLibcNotice: true })
  const runtime = createRuntime()
  try {
    const programs = loadStagedProgramPackage({
      name: family,
      distDir: join(root, "dist"),
      programs: artifacts.programs,
    })
    // The other cases need programs of other families, and run in the browsers.
    const cases = utilLinuxAcceptanceCases.filter(({ needs = [] }) => needs.length === 0)
    await runFamilyAcceptance({ runtime, packages: [programs], cases })
  } finally {
    await runtime.dispose()
  }
}, 120_000)
