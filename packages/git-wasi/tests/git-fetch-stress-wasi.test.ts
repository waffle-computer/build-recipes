import { afterAll, beforeAll } from "bun:test"
import { MaintenanceMode } from "./harness.ts"
import { testGitThreadedScenarios } from "./local-suite.ts"
import { transportScenario } from "./threaded-scenarios.ts"

testGitThreadedScenarios(MaintenanceMode.DISABLED, beforeAll, afterAll, [transportScenario(15)])
