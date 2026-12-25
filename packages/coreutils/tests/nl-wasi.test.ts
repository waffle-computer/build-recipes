import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"

function execute(
  session: FamilyAcceptanceSession,
  args: string[],
  input: string | Uint8Array = "",
  executable = "/usr/bin/nl",
) {
  return session.exec({
    stdin: input,
    executable,
    argv: ["nl"].concat(args),
    cwd: "/work",
    env: { PATH: "/usr/bin:/bin", PWD: "/work", LC_ALL: "C" },
  })
}

async function selectedNl(session: FamilyAcceptanceSession) {
  const runtime = session.runtime
  const handle = runtime.programs.get("nl")
  assert.ok(handle)
  assert.deepEqual(
    runtime.programs.status().map((entry) => entry.name),
    ["nl"],
  )
  assert.equal(handle.state.kind, "registered")
  assert.equal(runtime.programs.get("/bin/nl"), handle)
  assert.equal(await runtime.filesystem.lookup("/usr/bin/cat"), undefined)
  await runtime.filesystem.mkdirp("/work")
  await runtime.filesystem.writeFile("/work/input", "source\n\nend")
  const file = await execute(session, ["-ba", "-v42", "input"], "", "/bin/nl")
  assert.equal(file.exit.status, 0)
  assert.equal(new TextDecoder().decode(file.stdout), "    42\tsource\n    43\t\n    44\tend\n")
  assert.equal(file.stderr.length, 0)
  assert.equal(handle.state.kind, "loaded")
  const binary = await execute(
    session,
    ["-ba", "-w1", "-s:"],
    Uint8Array.from([255, 13, 10, 0, 10]),
  )
  assert.equal(binary.exit.status, 0)
  assert.deepEqual(binary.stdout, Uint8Array.from([49, 58, 255, 13, 10, 50, 58, 0, 10]))
  const bre = await execute(session, ["-b", "p^a+$", "-w1", "-s:"], "a+\naa\n")
  assert.equal(bre.exit.status, 0)
  assert.equal(new TextDecoder().decode(bre.stdout), "1:a+\n  aa\n")
  const missing = await execute(session, ["missing"])
  assert.equal(missing.exit.status, 1)
  assert.equal(missing.stdout.length, 0)
  assert.ok(missing.stderr.length > 0)
  await handle.remove()
  assert.equal(handle.state.kind, "removed")
  assert.equal(runtime.programs.get("nl"), undefined)
  assert.equal(await runtime.filesystem.lookup("/usr/bin/nl"), undefined)
  assert.equal(await runtime.filesystem.lookup("/bin/nl"), undefined)
}

test("the selectable nl catalog runs real file and stdin guests on one runtime", async () => {
  const coreutils = loadCoreutilsPrograms({ only: ["nl"] })
  const runtime = createRuntime({
    programs: { onDemand: [coreutils.pick("nl")] },
  })
  try {
    await runtime.programs.ready
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [{ name: "selected nl", family: "coreutils", run: selectedNl }],
    })
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 60_000)
