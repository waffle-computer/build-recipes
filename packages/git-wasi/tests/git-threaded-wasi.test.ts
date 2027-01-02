import { afterAll, beforeAll, test } from "bun:test"
import { runFamilyAcceptance } from "../../../tools/acceptance/session.ts"
import { cacheCase } from "./credential-cache.ts"
import { MaintenanceMode, withStagedGit } from "./harness.ts"
import { testGitThreadedScenarios } from "./local-suite.ts"

testGitThreadedScenarios(MaintenanceMode.DISABLED, beforeAll, afterAll)

test(
  cacheCase.name,
  async () => {
    await withStagedGit((runtime, git) =>
      runFamilyAcceptance({ runtime, packages: [git], cases: [cacheCase] }),
    )
  },
  120_000,
)
