import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { gzipAcceptanceCases } from "./acceptance.ts"

const gzip = loadStagedProgramPackage({
  name: FAMILY.GZIP,
  distDir: join(root, "dist"),
  programs: artifacts.programs,
})

test("gzip, gunzip and zcat answer as on Linux", async () => {
  const runtime = createRuntime()
  try {
    const cases = gzipAcceptanceCases.filter(({ needs }) => needs === undefined)
    await runFamilyAcceptance({ runtime, packages: [gzip], cases })
  } finally {
    await runtime.dispose()
  }
}, 120_000)

test("each name of the program is there in /bin too", async () => {
  const runtime = createRuntime({ programs: { onDemand: [gzip] } })
  try {
    for (const name of ["gzip", "gunzip", "zcat"]) {
      const { stdout } = await runtime.run(`/bin/${name}`, ["--version"])
      expect(new TextDecoder().decode(stdout.bytes)).toStartWith(`${name} 1.15\n`)
    }
  } finally {
    await runtime.dispose()
  }
}, 60_000)
