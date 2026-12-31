import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { Signal } from "../../../tools/acceptance/launch.ts"
import {
  commandRequest,
  runFamilyAcceptance,
  withProgramAcceptance,
} from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import artifacts from "../package-artifacts.json" with { type: "json" }
import { root } from "../scripts/source.ts"
import { gawkAcceptanceCases } from "./acceptance.ts"

const gawk = loadStagedProgramPackage({
  name: FAMILY.GAWK,
  distDir: join(root, "dist"),
  programs: artifacts.programs,
})

test("GNU Awk agrees with Linux and leaves awk available for another package", async () => {
  const runtime = createRuntime({ programs: { onDemand: [gawk] } })
  try {
    await runtime.programs.ready
    const handle = runtime.programs.get(FAMILY.GAWK)
    expect(handle?.state.kind).toBe("registered")
    expect(runtime.programs.get("/bin/gawk")).toBe(handle)
    expect(runtime.programs.get("/usr/bin/awk")).toBeUndefined()
    const cases = gawkAcceptanceCases.filter(({ needs }) => needs === undefined)
    await runFamilyAcceptance({ runtime, packages: [], cases })
    expect(handle?.state.kind).toBe("loaded")
  } finally {
    await runtime.dispose()
  }
}, 120_000)

test("removing a registered gawk preserves a caller's replacement", async () => {
  const runtime = createRuntime({ programs: { onDemand: [gawk] } })
  try {
    await runtime.programs.ready
    const handle = runtime.programs.get(FAMILY.GAWK)
    if (!handle) throw new Error("gawk was not registered")
    await runtime.filesystem.writeFile("/usr/bin/gawk", "replacement")
    await handle.remove()
    expect(await runtime.filesystem.lookup("/bin/gawk")).toBeUndefined()
    const file = await runtime.filesystem.readFile("/usr/bin/gawk")
    expect(new TextDecoder().decode(file)).toBe("replacement")
  } finally {
    await runtime.dispose()
  }
}, 60_000)

test("removal waits for an interrupted loop and keeps the caller's runtime", async () => {
  const runtime = createRuntime({ programs: { onDemand: [gawk] } })
  try {
    await runtime.programs.ready
    const handle = runtime.programs.get(FAMILY.GAWK)
    if (!handle) throw new Error("gawk was not registered")
    await withProgramAcceptance({ runtime, packages: [] }, async (session) => {
      const running = session.spawn(
        commandRequest([FAMILY.GAWK, 'BEGIN {print "ready"; fflush(); for (;;) {}}']),
      )
      await running.waitForOutput("ready")
      let retired = false
      const removed = handle.remove().then(() => {
        retired = true
      })
      await runtime.filesystem.writeFile("/while-removing", "still running")
      expect(retired).toBe(false)
      await running.signal(Signal.SIGINT)
      expect(await running.exit).toEqual({ kind: "signaled", code: Signal.SIGINT, status: 130 })
      await removed
    })
    expect(runtime.programs.get(FAMILY.GAWK)).toBeUndefined()
    expect(runtime.disposed).toBe(false)
  } finally {
    await runtime.dispose()
  }
}, 120_000)
