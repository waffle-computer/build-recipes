// Runs Blender sessions on the Waffle runtime under Node, one after another:
//   node session-worker.ts <setup JSON>
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { createRuntime } from "@waffle-os/runtime"
import { nodeWorkers } from "@waffle-os/runtime/adapter/node"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import type { RunRequest, RunResult, SessionSetup } from "./protocol.ts"

const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
const HOME = "/home/blender"
const MILLISECONDS_PER_SECOND = 1000

const setup = JSON.parse(process.argv[2]!) as SessionSetup
const environment = Object.assign(
  { HOME, TMPDIR: "/tmp", LANG: "C.UTF-8", PATH: "/usr/bin:/bin" },
  setup.environment,
)
const workers = nodeWorkers()
const runtime = createRuntime({ filesystem: { storage: "memory" }, workers })

async function prepareGuest(): Promise<void> {
  await runtime.filesystem.ready()
  for (const directory of [HOME, "/tmp"]) await runtime.filesystem.mkdirp(directory)
  await runtime.mounts.mount({ type: "host", at: setup.work, hostPath: setup.work })
  const { path, wasm, receipt } = setup.program
  const program = {
    path,
    source: async () => new Uint8Array(readFileSync(join(setup.install, wasm))),
    prepared: JSON.parse(readFileSync(join(setup.install, receipt), "utf8")),
  }
  await installPrograms(runtime, [defineProgramPackage({ name: "blender", programs: [program] })])
}

async function run({ args, cwd, log }: RunRequest): Promise<RunResult> {
  const started = performance.now()
  const result = await runtime.run(setup.program.path, args, {
    cwd,
    env: environment,
    stdin: "closed",
    deadlineMs: setup.deadlineMs,
    stdout: { limitBytes: OUTPUT_LIMIT_BYTES },
    stderr: { limitBytes: OUTPUT_LIMIT_BYTES },
  })
  writeFileSync(log, Buffer.concat([result.stdout.bytes, result.stderr.bytes]))
  const { exit } = result
  return {
    code: exit?.kind === "exited" ? exit.code : null,
    ending: JSON.stringify(exit ?? "no exit status"),
    seconds: (performance.now() - started) / MILLISECONDS_PER_SECOND,
  }
}

await prepareGuest()
for await (const line of createInterface({ input: process.stdin })) {
  process.stdout.write(`${JSON.stringify(await run(JSON.parse(line) as RunRequest))}\n`)
}
await runtime.dispose()
await workers.exited()
