import assert from "node:assert/strict"
import { availableParallelism } from "node:os"
import { runTool } from "../../static-libs/scripts/cmake-toolchain.ts"
import { configureBlender, type ConfiguredBlender } from "./configure.ts"
import { installBlender, stageBlenderDist } from "./install.ts"
import { registeredTests } from "./registered-tests.ts"
import { prepareBlenderSource } from "./source.ts"
import { linkTestData } from "./test-data.ts"

/** A cold build compiles about 7,000 files on a four-core hosted runner. */
const BUILD_TIMEOUT_SECONDS = 3 * 60 * 60
const COMMAND = {
  TEST_DATA: "test-data",
  CONFIGURE: "configure",
  BUILD: "build",
  INSTALL: "install",
  STAGE: "stage",
} as const
const USAGE = `Usage: bun packages/blender/scripts/cli.ts <${Object.values(COMMAND).join("|")}> [cmake target...]`

function build({ dirs, host, env }: ConfiguredBlender, targets: readonly string[]): void {
  const selected = targets.length > 0 ? ["--target"].concat(targets) : []
  const jobs = String(availableParallelism())
  runTool(
    host.tools.cmake,
    ["--build", dirs.build, "--parallel", jobs].concat(selected),
    dirs.build,
    env,
    BUILD_TIMEOUT_SECONDS,
  )
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...targets] = argv
  assert.ok((Object.values(COMMAND) as readonly (string | undefined)[]).includes(command), USAGE)
  assert.ok(targets.length === 0 || command === COMMAND.BUILD, USAGE)
  if (command === COMMAND.TEST_DATA) return linkTestData(await prepareBlenderSource())
  if (command === COMMAND.STAGE) return stageBlenderDist()
  const configured = await configureBlender()
  if (command === COMMAND.CONFIGURE) return
  if (command === COMMAND.BUILD) return build(configured, targets)
  const tests = registeredTests(configured.dirs.build, configured.host.tools.cmake)
  build(configured, targets)
  await installBlender(configured, tests)
}

await main(process.argv.slice(2))
