import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { RedirectKind, Signal } from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import { runFamilyAcceptance, stdinCommandRequest } from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { grepGnuAcceptanceCases } from "./acceptance.ts"

const grep = loadStagedProgramPackage({
  name: FAMILY.GREP_GNU,
  distDir: join(root, "dist"),
  programs: artifacts.programs,
})

test("GNU grep and PCRE2 answer as on Linux", async () => {
  const runtime = createRuntime()
  try {
    await runFamilyAcceptance({ runtime, packages: [grep], cases: grepGnuAcceptanceCases })
  } finally {
    await runtime.dispose()
  }
}, 120_000)

test("grep exits silently on a broken pipe", async () => {
  const runtime = createRuntime()
  try {
    await runFamilyAcceptance({
      runtime,
      packages: [grep],
      launcher: launcherPackage(),
      cases: [
        {
          name: "SIGPIPE",
          family: FAMILY.GREP_GNU,
          run: async (session) => {
            const command = stdinCommandRequest([FAMILY.GREP_GNU, "-P", "hit"], "hit\n")
            const result = await session.exec({
              ...command,
              redirects: [{ kind: RedirectKind.BROKEN_PIPE, fd: 1 }],
            })
            expect(result.exit.status).toBe(128 + Signal.SIGPIPE)
            expect(result.stderr.length).toBe(0)
          },
        },
      ],
    })
  } finally {
    await runtime.dispose()
  }
}, 60_000)
