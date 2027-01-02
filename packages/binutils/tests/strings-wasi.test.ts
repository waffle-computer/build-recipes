import { join } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { binutilsAcceptanceCases } from "../../../tools/browser/binutils-acceptance.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"

const family = FAMILY.BINUTILS
/** Much longer than the cases take, which include 7 MB of input. */
const HANG_LIMIT_MS = 300_000

test(
  "strings answers as on Linux",
  async () => {
    admitProgramArtifacts(root, { family, requireCompanions: true, requireWasiLibcNotice: true })
    const program = loadStagedProgramPackage({
      name: family,
      distDir: join(root, "dist"),
      programs: artifacts.programs,
    })
    const runtime = createRuntime()
    try {
      await installPrograms(runtime, [program])
      await runFamilyAcceptance({ runtime, packages: [], cases: binutilsAcceptanceCases })
    } finally {
      await runtime.dispose()
    }
  },
  HANG_LIMIT_MS,
)
