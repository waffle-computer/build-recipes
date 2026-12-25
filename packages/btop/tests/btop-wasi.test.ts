import assert from "node:assert/strict"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { packageRoot } from "../scripts/source.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }

test("the staged threaded btop reports the upstream version and handles arguments", async () => {
  const { programs } = admitProgramArtifacts(packageRoot, {
    family: FAMILY.BTOP,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  assert.deepEqual(
    programs.map((program) => program.id),
    ["btop"],
  )
  const catalog = loadStagedProgramPackage({
    name: "btop",
    distDir: join(packageRoot, "dist"),
    programs: artifacts.programs,
  })
  const runtime = createRuntime()
  try {
    await installPrograms(runtime, [catalog])
    for (const [arg, status, output] of [
      ["-V", 0, /^btop version: 1\.4\.5\s*$/],
      ["--help", 0, /Usage: btop \[OPTIONS\]/],
      ["--unknown-option", 1, /Unknown argument '--unknown-option'/],
    ] as const) {
      const result = await runtime.run("/usr/bin/btop", [arg])
      const stderr = new TextDecoder().decode(result.stderr.bytes)
      assert.equal(result.exit?.kind, "exited", stderr)
      assert.equal(result.exit.code, status, stderr)
      assert.equal(result.stdout.truncated, false)
      assert.equal(result.stderr.truncated, false)
      assert.equal(stderr, "")
      assert.match(stripVTControlCharacters(new TextDecoder().decode(result.stdout.bytes)), output)
    }
  } finally {
    await runtime.dispose()
  }
}, 90_000)
