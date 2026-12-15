import { afterAll, beforeAll } from "bun:test"
import { MaintenanceMode } from "./harness.ts"
import { testGitThreadedScenarios } from "./local-suite.ts"

testGitThreadedScenarios(MaintenanceMode.FOREGROUND, beforeAll, afterAll)
