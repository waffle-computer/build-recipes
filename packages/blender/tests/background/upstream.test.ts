import assert from "node:assert/strict"
import { afterAll, describe, test } from "bun:test"
import { mkdirSync, readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join, resolve } from "node:path"
import { BLENDER_INSTALL } from "../../scripts/install.ts"
import { workRoot } from "../../scripts/lock.ts"
import type { RegisteredTest } from "../../scripts/registered-tests.ts"
import { EXPECTED_FAILURES } from "./expected-failures.ts"
import { backgroundArgs } from "./invocation.ts"
import { checkOutcome } from "./outcome.ts"
import { SessionPool } from "./session-pool.ts"

/** Hang caps, not speed targets. The second also covers the time a test waits for a worker. */
const RUN_DEADLINE_MS = 1_800_000
const SUITE_DEADLINE_MS = 14_400_000
/** One session keeps several threads busy. */
const CORES_PER_SESSION = 4
const LOGS = resolve(workRoot, "test-logs")

/**
 * BLENDER_TESTS narrows to names matching a pattern. BLENDER_TEST_SHARD=2/4 takes every fourth
 * test starting with the second, so shards cost about the same.
 */
function selectTests(tests: readonly RegisteredTest[]): readonly RegisteredTest[] {
  const pattern = new RegExp(process.env.BLENDER_TESTS ?? "")
  const [shard, shards] = (process.env.BLENDER_TEST_SHARD ?? "1/1").split("/").map(Number)
  assert.ok(shard && shards && shard <= shards, "BLENDER_TEST_SHARD is <shard>/<shards>")
  return tests
    .filter(({ name }) => pattern.test(name))
    .filter((_, index) => index % shards === shard - 1)
}

const registered = JSON.parse(
  readFileSync(join(BLENDER_INSTALL.root, BLENDER_INSTALL.tests), "utf8"),
) as readonly RegisteredTest[]
const selected = selectTests(registered)
assert.ok(selected.length, "No Blender tests selected. Check BLENDER_TESTS and BLENDER_TEST_SHARD.")
const size = Number(
  process.env.BLENDER_TEST_SESSIONS ??
    Math.max(1, Math.floor(availableParallelism() / CORES_PER_SESSION)),
)
mkdirSync(LOGS, { recursive: true })
const pool = new SessionPool(size, RUN_DEADLINE_MS, LOGS)
afterAll(() => pool.dispose())

describe("Blender's own background tests", () => {
  const runs = selected.map((registration) => {
    const { name } = registration
    const args = backgroundArgs(registration)
    const log = join(LOGS, `${name.replaceAll("/", "-")}.log`)
    return { name, log, result: pool.run({ args, cwd: "/tmp", log }) }
  })
  for (const { name, log, result } of runs) {
    test(
      name,
      async () => {
        const run = await result
        console.log(`${name}: ${run.seconds.toFixed(1)} s`)
        checkOutcome(run, readFileSync(log, "utf8"), EXPECTED_FAILURES[name])
      },
      SUITE_DEADLINE_MS,
    )
  }
})

test("the expected failures name registered tests", () => {
  const names = new Set(registered.map(({ name }) => name))
  assert.deepEqual(
    Object.keys(EXPECTED_FAILURES).filter((name) => !names.has(name)),
    [],
  )
})
