import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { checkFastfetch } from "./check.ts"
import { test } from "bun:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { describePayloadArchive } from "../../../tools/payloads/archive.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { root } from "../scripts/source.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }

const family = FAMILY.FASTFETCH

async function install(runtime: Runtime) {
  const { payloads } = admitProgramArtifacts(root, {
    family,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  const catalog = loadStagedProgramPackage({
    name: family,
    distDir: join(root, "dist"),
    programs: artifacts.programs,
  })
  await installPrograms(runtime, [catalog])
  const [payload] = payloads
  assert(payload)
  const { files } = describePayloadArchive(readFileSync(join(root, payload.path)), payload.filename)
  await runtime.filesystem.mkdirp(payload.mountPath)
  for (const [member, bytes] of files)
    await runtime.filesystem.writeFile(join(payload.mountPath, member), bytes)
}

test("the installed command reads guest files and pads its own output on wide and narrow terminals", async () => {
  const runtime = createRuntime()
  try {
    await install(runtime)
    await checkFastfetch(runtime)
  } finally {
    await runtime.dispose()
  }
}, 90_000)
