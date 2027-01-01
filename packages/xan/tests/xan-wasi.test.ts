import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { RedirectKind } from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  commandRequest,
  runCases,
  withProgramAcceptance,
} from "../../../tools/acceptance/session.ts"
import { compileTestGuest } from "../../../tools/acceptance/test-guest.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { checkPager, xanAcceptanceCases } from "./acceptance.ts"

const family = FAMILY.XAN
const MANY_ROWS = 300_000

/** The program `less` of this test, because the pager's own family may not be built here. */
function pagerPackage() {
  const scratch = mkdtempSync(join(tmpdir(), "xan-pager-"))
  try {
    const output = join(scratch, "less.wasm")
    compileTestGuest(join(import.meta.dirname, "pager.c"), output)
    const bytes = new Uint8Array(readFileSync(output))
    return {
      name: "test-pager",
      programs: [{ path: "/usr/bin/less", source: () => Promise.resolve(bytes) }],
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test("the staged program answers as on Linux", async () => {
  admitProgramArtifacts(root, { family, requireCompanions: true, requireWasiLibcNotice: true })
  const xan = loadStagedProgramPackage({
    name: family,
    distDir: join(root, "dist"),
    programs: artifacts.programs,
  })
  const runtime = createRuntime()
  const packages = [xan, pagerPackage()]
  try {
    await withProgramAcceptance(
      { runtime, packages, launcher: launcherPackage() },
      async (session) => {
        await runCases(
          session,
          xanAcceptanceCases.filter(({ needs = [] }) => needs.length === 0),
        )
        await session.filesystem.mkdirp("/tmp/xan-guest")
        await checkPager(session)
        // A reader that has gone ends the program quietly.
        const rows = Array.from({ length: MANY_ROWS }, (_, row) => `${row}\n`)
        await session.filesystem.writeFile("/tmp/xan-guest/many.csv", `n\n${rows.join("")}`)
        const { exit, stderr } = await session.exec({
          ...commandRequest(["xan", "cat", "rows", "many.csv"], "/tmp/xan-guest"),
          redirects: [{ kind: RedirectKind.BROKEN_PIPE, fd: 1 }],
        })
        expect({ exit, said: new TextDecoder().decode(stderr) }).toMatchObject({
          exit: { kind: "exited", code: 0 },
          said: "",
        })
      },
    )
  } finally {
    await runtime.dispose()
  }
}, 180_000)
