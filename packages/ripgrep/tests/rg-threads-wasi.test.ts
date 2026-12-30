import assert from "node:assert/strict"
import { dirname, resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import { runCountingTasks } from "../../../tools/acceptance/task-count.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { nativeOracleEnvironment } from "../../../tools/native-program-oracle.ts"
import { packageRoot } from "../scripts/build-config.ts"
import {
  rgThreadRecording,
  rgThreadTree,
  searchThreads,
  sortedLines,
} from "./helpers/rg-thread-cases.ts"

const tree = "/workspace/tree"
const decoder = new TextDecoder()
const executable = "/usr/bin/rg-threads"

test("rg-threads -j4 prints the native line set from its own threads without aliasing /usr/bin/rg", async () => {
  const runtime = createRuntime()
  try {
    const rgThreadsPkg = loadStagedProgramPackage({
      name: "ripgrep-threads",
      distDir: resolve(packageRoot, "dist"),
      programs: [{ id: "rg-threads", path: executable }],
    })
    await installPrograms(runtime, [rgThreadsPkg])
    assert.equal(await runtime.filesystem.lookup("/usr/bin/rg"), undefined)
    for (const [path, content] of Object.entries(rgThreadTree())) {
      const full = `${tree}/${path}`
      await runtime.filesystem.mkdirp(dirname(full))
      await runtime.filesystem.writeFile(full, content)
    }
    for (const recorded of rgThreadRecording().cases) {
      const { result, tasks } = await runCountingTasks(
        runtime,
        [executable, ...recorded.args],
        { cwd: tree, env: nativeOracleEnvironment },
        [executable, "--version"],
      )
      const stderr = decoder.decode(result.stderr.bytes)
      assert.equal(result.exit?.kind, "exited", `${recorded.name}: ${stderr}`)
      assert.equal(result.exit.code, recorded.status, stderr)
      assert.equal(result.stdout.truncated, false)
      assert.equal(result.stderr.truncated, false)
      assert.deepEqual(sortedLines(decoder.decode(result.stdout.bytes)), recorded.sortedLines)
      assert.equal(stderr, recorded.stderr, recorded.name)
      assert.equal(tasks, searchThreads, recorded.name)
    }
  } finally {
    await runtime.dispose()
  }
}, 120_000)
