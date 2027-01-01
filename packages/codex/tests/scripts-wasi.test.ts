import { afterAll, beforeAll, expect, test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { join } from "node:path"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { DASH_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import { root } from "../scripts/source.ts"
import { builtInModels, CODEX, guestWithCodex, HOME, WORK } from "./guest.ts"
import { ModelServer, offeredTools, type ModelRequest } from "./model-server.ts"

const TEST_TIMEOUT_MS = 180_000
const MODELS = ["gpt-6.3-astra", "gpt-6-sol"]
const CALL = { SCRIPT: "exec", WAIT: "wait" } as const
const ID = { WORK: "work", LOOP: "loop", STOP: "stop", CHECK: "check" } as const
const SHELL = "/bin/sh"
let runtime: Runtime

beforeAll(async () => {
  runtime = await guestWithCodex()
  const dash = loadStagedProgramPackage({
    name: FAMILY.DASH,
    distDir: join(root, "../dash/dist"),
    programs: [{ id: DASH_PROGRAM_ID, path: "/usr/bin/dash", aliases: [SHELL, "/usr/bin/sh"] }],
  })
  await runtime.programs.onDemand(dash)
}, TEST_TIMEOUT_MS)

afterAll(() => runtime?.dispose())

function script(call_id: string, input: string) {
  return { type: "custom_tool_call", name: CALL.SCRIPT, call_id, input }
}

function lastResult(request: ModelRequest) {
  return request.input.findLast((item) => item.output !== undefined)
}

function output(request: ModelRequest) {
  return JSON.stringify(lastResult(request)?.output ?? "")
}

function scenario(file: string) {
  const patch = `*** Begin Patch\n*** Add File: ${file}\n+from the script\n*** End Patch\n`
  const run = `// @exec: {"yield_time_ms": 60000}
const result = await tools.exec_command({cmd: "printf 'from the shell'", login: false});
await tools.apply_patch(${JSON.stringify(patch)});
store("saved", result.output);
text("stored " + load("saved"));`
  const loop = 'text("running"); yield_control(); for (;;) {}'
  const check = 'text("recovered " + load("saved"));'
  return (request: ModelRequest) => {
    switch (lastResult(request)?.call_id) {
      case undefined:
        return script(ID.WORK, run)
      case ID.WORK:
        return script(ID.LOOP, loop)
      case ID.LOOP:
        return stop(request)
      case ID.STOP:
        return script(ID.CHECK, check)
      default:
        return undefined
    }
  }
}

function stop(request: ModelRequest) {
  const cell = /Script running with cell ID ([^\\\s"]+)/.exec(output(request))?.[1]
  if (!cell) return undefined
  return {
    type: "function_call",
    name: CALL.WAIT,
    call_id: ID.STOP,
    arguments: JSON.stringify({ cell_id: cell, terminate: true }),
  }
}

for (const model of MODELS)
  test(
    `${model} runs tools, stops a loop and keeps its session`,
    async () => {
      const file = model + ".txt"
      const server = new ModelServer(builtInModels, scenario(file))
      const result = await runtime.run(
        CODEX,
        ["exec", "--skip-git-repo-check", "-m", model, "Run the script"],
        {
          cwd: WORK,
          env: { HOME, PATH: "/usr/bin:/bin", SHELL },
          networkEgress: server.egress,
          deadlineMs: TEST_TIMEOUT_MS / 2,
        },
      )
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
      const [first, ...rest] = server.requests
      expect(first.model).toBe(model)
      const offered = offeredTools(first)
      expect(offered).toEqual(expect.arrayContaining([CALL.SCRIPT, CALL.WAIT]))
      expect(offered).not.toContain("exec_command")
      expect(offered).not.toContain("apply_patch")
      expect(JSON.stringify(first)).not.toContain("<direct_tools>")
      expect(rest.map(output)).toEqual([
        expect.stringContaining("stored from the shell"),
        expect.stringContaining("Script running with cell ID"),
        expect.stringContaining("Script terminated"),
        expect.stringContaining("recovered from the shell"),
      ])
      const bytes = await runtime.filesystem.readFile(join(WORK, file))
      expect(new TextDecoder().decode(bytes)).toBe("from the script\n")
    },
    TEST_TIMEOUT_MS,
  )
