import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { lessAcceptanceCases } from "./acceptance.ts"

const family = FAMILY.LESS

test("the staged pager copies pipes and responds to terminal input", async () => {
  admitProgramArtifacts(root, { family, requireCompanions: true, requireWasiLibcNotice: true })
  const notices = readFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), "utf8")
  expect(notices).toContain("ncurses/tinfo/read_termcap.c")
  expect(notices).toContain("1992, 1993")
  expect(notices).toContain("1980, 1993")
  expect(notices).toContain("BSD-3-Clause AND BSD-4-Clause-UC")
  const less = loadStagedProgramPackage({
    name: family,
    distDir: join(root, "dist"),
    programs: artifacts.programs,
  })
  const runtime = createRuntime()
  try {
    await runFamilyAcceptance({
      runtime,
      packages: [less],
      cases: lessAcceptanceCases.filter((item) => !item.needs),
    })
  } finally {
    await runtime.dispose()
  }
}, 180_000)
