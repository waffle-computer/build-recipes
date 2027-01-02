import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import dash from "../../dash/package-artifacts.json" with { type: "json" }
import awk from "../package-artifacts.json" with { type: "json" }
import { awkProcessCases } from "./acceptance.ts"

const packages = [
  loadStagedProgramPackage({
    name: FAMILY.AWK,
    distDir: new URL("../dist", import.meta.url).pathname,
    programs: awk.programs,
  }),
  loadStagedProgramPackage({
    name: FAMILY.DASH,
    distDir: new URL("../../dash/dist", import.meta.url).pathname,
    programs: dash.programs,
  }),
]

test("One True Awk runs commands with the guest shell", async () => {
  const runtime = createRuntime()
  try {
    const cases = awkProcessCases.filter(({ needs }) => !needs?.includes(FAMILY.COREUTILS))
    await runFamilyAcceptance({ runtime, packages, cases })
  } finally {
    await runtime.dispose()
  }
}, 120_000)
