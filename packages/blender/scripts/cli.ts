import assert from "node:assert/strict"
import { availableParallelism } from "node:os"
import { runTool } from "../../static-libs/scripts/cmake-toolchain.ts"
import { configureBlender } from "./configure.ts"

const COMMAND = { CONFIGURE: "configure", BUILD: "build" } as const
const USAGE = "Usage: bun packages/blender/scripts/cli.ts <configure|build> [cmake target...]"

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...targets] = argv
  assert.ok(command === COMMAND.CONFIGURE || command === COMMAND.BUILD, USAGE)
  const { dirs, host, env } = await configureBlender()
  if (command === COMMAND.CONFIGURE) return
  const selected = targets.length > 0 ? ["--target"].concat(targets) : []
  const jobs = String(availableParallelism())
  runTool(
    host.tools.cmake,
    ["--build", dirs.build, "--parallel", jobs].concat(selected),
    dirs.build,
    env,
  )
}

await main(process.argv.slice(2))
