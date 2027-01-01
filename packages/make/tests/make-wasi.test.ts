import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { makeAcceptanceCases } from "./acceptance.ts"

const make = loadStagedProgramPackage({
  name: FAMILY.MAKE,
  distDir: join(root, "dist"),
  programs: artifacts.programs,
})

test("make matches Linux without any installed shell", async () => {
  const runtime = createRuntime()
  try {
    const cases = makeAcceptanceCases.filter(({ needs }) => !needs)
    await runFamilyAcceptance({ runtime, packages: [make], cases })
  } finally {
    await runtime.dispose()
  }
}, 180_000)

test("the /bin alias runs GNU make with the jobserver and no loadable code", async () => {
  const runtime = createRuntime({ programs: { onDemand: [make] } })
  try {
    const stdin = new TextEncoder().encode("all: ; $(info $(MAKE_VERSION) $(.FEATURES))\n")
    const result = await runtime.run("/bin/make", ["-f", "-"], { stdin })
    const features = new TextDecoder().decode(result.stdout.bytes).split(/\s+/)
    expect(features[0]).toBe("4.4.1")
    expect(features).toContain("jobserver")
    expect(features).not.toContain("guile")
    expect(features).not.toContain("load")
  } finally {
    await runtime.dispose()
  }
}, 60_000)
