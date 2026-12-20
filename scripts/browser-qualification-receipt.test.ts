import assert from "node:assert/strict"
import { test } from "bun:test"
import { BROWSER_ENGINES, FAMILY } from "../tools/release-schema.ts"
import {
  requiredConsumerProbes,
  verifyConsumerQualificationEntries,
} from "./browser-qualification-receipt.ts"
import { assertCommandOutcome } from "./program-registry-consumer.ts"
import { ORDINARY_EXIT_KIND } from "./qualification-policy.ts"

test("every hosted engine requires btop smoke evidence and rejects a stale version", () => {
  const families = [FAMILY.BTOP]
  const [smoke] = requiredConsumerProbes(families)
  assert.ok(smoke)
  const command = {
    exitKind: ORDINARY_EXIT_KIND,
    status: 0,
    stdout: "btop version: \x1b[1m1.4.5\x1b[0m\n",
    stderr: "",
    stopRequested: null,
    startFailure: "",
  }
  const stale = { ...command, stdout: command.stdout.replace("1.4.5", "1.4.4") }
  for (const engine of BROWSER_ENGINES) {
    assert.throws(
      () => verifyConsumerQualificationEntries([], engine, families),
      /missing required probes: btop\/smoke/,
    )
    const expectation = smoke.probe.expect[engine]
    assertCommandOutcome(command, smoke.probe, expectation)
    assert.throws(() => assertCommandOutcome(stale, smoke.probe, expectation))
  }
})
