import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { testFixtures, type BuiltFixtures } from "./fixtures.ts"
import { MaintenanceMode, verifyScenarioAgainstOracle } from "./harness.ts"
import { EVERYDAY_SCENARIOS } from "./everyday-scenarios.ts"
import { ADDED_SCENARIOS, LOCAL_SCENARIOS } from "./scenarios.ts"
import { THREADED_SCENARIOS } from "./threaded-scenarios.ts"

/** What a fork loads that goes on in a function outside `usual-forks.json`. */
const REST_OF_COPIES = "git.fork-rest.wasm"

let fixtures: BuiltFixtures
before(() => {
  fixtures = testFixtures()
})
after(() => fixtures?.cleanup())

for (const scenario of LOCAL_SCENARIOS.concat(
  ADDED_SCENARIOS,
  THREADED_SCENARIOS,
  EVERYDAY_SCENARIOS,
)) {
  const { name, forksUnusually = false } = scenario
  test(`${name} ${forksUnusually ? "loads all copies" : "needs only the first file of copies"}`, async () => {
    const { copies } = await verifyScenarioAgainstOracle(
      scenario,
      fixtures,
      MaintenanceMode.FOREGROUND,
    )
    assert.equal(copies.includes(REST_OF_COPIES), forksUnusually, `it loaded ${copies.join(", ")}`)
  })
}
