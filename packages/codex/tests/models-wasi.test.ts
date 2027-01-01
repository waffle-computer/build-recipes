import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Runtime } from "@waffle-os/runtime"
import { builtInModels, CODEX, guestWithCodex, HOME, type Model, WORK } from "./guest.ts"
import { ModelServer, offeredTools } from "./model-server.ts"

const TEST_TIMEOUT_MS = 120_000
/** What a model needs to do anything here. Every other tool is extra. */
const NEEDED = ["exec_command", "apply_patch"]
const SCRIPT_TOOLS = ["exec", "wait"]
/** What a model has as `tool_mode` if it would call its tools from a script. */
const SCRIPT_MODES: readonly unknown[] = ["code_mode", "code_mode_only"]
const NOTE = "<direct_tools>"

const scripting = builtInModels.find(({ tool_mode }) => SCRIPT_MODES.includes(tool_mode))
if (!scripting)
  throw new Error("No model of this version writes scripts. Is the fallback still needed?")
/** Only the service knows these, as it will be with models that are newer than this Codex. */
const newer: Model = { ...scripting, slug: "newer-than-codex" }
const direct: Model = { ...newer, slug: "newer-without-scripts", tool_mode: "direct" }
const listed = builtInModels.concat(newer, direct)

const server = new ModelServer(listed)
describe("with the script helper", withHelper)

function withHelper() {
  let runtime: Runtime

  beforeAll(async () => {
    runtime = await guestWithCodex()
  }, TEST_TIMEOUT_MS)

  afterAll(() => runtime?.dispose())

  for (const { slug, tool_mode } of listed)
    test(
      `${slug} gets tools that work here`,
      async () => {
        const before = server.requests.length
        const result = await runtime.run(
          CODEX,
          ["exec", "--skip-git-repo-check", "-m", slug, "Say done"],
          { cwd: WORK, env: { HOME, PATH: "/usr/bin" }, networkEgress: server.egress },
        )
        expect(result.exit).toMatchObject({ kind: "exited", code: 0 })

        const requests = server.requests.slice(before)
        expect(requests.map(({ model }) => model)).toEqual([slug])
        const tools = offeredTools(requests[0]!)
        const scripted = SCRIPT_MODES.includes(tool_mode)
        expect(tools).toEqual(expect.arrayContaining(scripted ? SCRIPT_TOOLS : NEEDED))
        for (const name of scripted ? NEEDED : SCRIPT_TOOLS) expect(tools).not.toContain(name)
        expect(JSON.stringify(requests[0])).not.toContain(NOTE)
        expect(Buffer.from(result.stderr.bytes).toString()).not.toContain("will fail closed")
      },
      TEST_TIMEOUT_MS,
    )

  test("the models come from the service's list", () => expect(server.lists).toBeGreaterThan(0))
}

test(
  "a missing helper gives a script model ordinary tools and one notice",
  async () => {
    const fallback = await guestWithCodex({ helper: false })
    try {
      const result = await fallback.run(
        CODEX,
        ["exec", "--skip-git-repo-check", "-m", newer.slug, "Say done"],
        { cwd: WORK, env: { HOME, PATH: "/usr/bin" }, networkEgress: server.egress },
      )
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
      const request = server.requests.at(-1)!
      expect(request.model).toBe(newer.slug)
      expect(offeredTools(request)).toEqual(expect.arrayContaining(NEEDED))
      expect(offeredTools(request)).not.toContain("exec")
      expect(JSON.stringify(request).split(NOTE)).toHaveLength(2)
    } finally {
      await fallback.dispose()
    }
  },
  TEST_TIMEOUT_MS,
)
