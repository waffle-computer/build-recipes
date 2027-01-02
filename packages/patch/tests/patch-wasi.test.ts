import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { patchAcceptanceCases } from "./acceptance.ts"

const patch = loadStagedProgramPackage({
  name: FAMILY.PATCH,
  distDir: join(root, "dist"),
  programs: artifacts.programs,
})

test("GNU patch answers as on Linux", async () => {
  const runtime = createRuntime()
  try {
    const cases = patchAcceptanceCases.filter(({ needs }) => needs === undefined)
    await runFamilyAcceptance({ runtime, packages: [patch], cases })
  } finally {
    await runtime.dispose()
  }
}, 120_000)

test("/bin/patch runs the pinned program", async () => {
  const runtime = createRuntime({ programs: { onDemand: [patch] } })
  try {
    const { stdout } = await runtime.run("/bin/patch", ["--version"])
    expect(new TextDecoder().decode(stdout.bytes)).toStartWith("GNU patch 2.8\n")
  } finally {
    await runtime.dispose()
  }
}, 60_000)
