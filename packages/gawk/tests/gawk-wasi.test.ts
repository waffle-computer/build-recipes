import { join } from "node:path"
import { expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { Signal } from "../../../tools/acceptance/launch.ts"
import {
  commandRequest,
  expectExecution,
  type FamilyAcceptanceSession,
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

async function interruptLoop(session: FamilyAcceptanceSession) {
  const { runtime } = session
  const handle = runtime.programs.get(FAMILY.GAWK)
  if (!handle) throw new Error("gawk was not registered")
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
  expect(runtime.programs.get(FAMILY.GAWK)).toBeUndefined()
  expect(runtime.disposed).toBe(false)
  const file = await runtime.filesystem.readFile("/while-removing")
  expect(new TextDecoder().decode(file)).toBe("still running")
}

test("removal waits for an interrupted loop and keeps the caller's runtime", async () => {
  const runtime = createRuntime({ programs: { onDemand: [gawk] } })
  try {
    await runtime.programs.ready
    await withProgramAcceptance({ runtime, packages: [] }, interruptLoop)
  } finally {
    await runtime.dispose()
  }
}, 120_000)

async function checkCwd(session: FamilyAcceptanceSession) {
  const { filesystem } = session
  await filesystem.writeFile("/prog.awk", '{print "wrong script"}\n')
  await filesystem.writeFile("/data", "wrong input\n")
  for (const pwd of [undefined, "/", "/absent"]) {
    const cwd = pwd === "/absent" ? "/work/café" : "/work/nested"
    await filesystem.mkdirp(cwd)
    await filesystem.writeFile(`${cwd}/data`, "nested\n")
    await filesystem.writeFile(
      `${cwd}/prog.awk`,
      '{print $0, ("PWD" in ENVIRON ? ENVIRON["PWD"] : "absent"); print > "out"}\n',
    )
    const env = { LC_ALL: "C.UTF-8", ...(pwd === undefined ? {} : { PWD: pwd }) }
    const result = await session.exec({
      executable: "/bin/gawk",
      argv: [FAMILY.GAWK, "-f", "prog.awk", "data"],
      cwd,
      env,
    })
    expectExecution(result, 0, `nested ${pwd ?? "absent"}\n`)
    expect(new TextDecoder().decode(await filesystem.readFile(`${cwd}/out`))).toBe("nested\n")
    expect(await filesystem.lookup("/out")).toBeUndefined()
  }
}

test("relative scripts, input and output use the working directory with missing or forged PWD", async () => {
  const runtime = createRuntime()
  try {
    await withProgramAcceptance({ runtime, packages: [gawk] }, checkCwd)
  } finally {
    await runtime.dispose()
  }
}, 60_000)
