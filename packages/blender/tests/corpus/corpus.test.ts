import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { workRoot } from "../../scripts/lock.ts"
import { SessionPool } from "../background/session-pool.ts"
import { collidePointers } from "./collide-pointers.ts"
import { runDesktopBlender } from "./desktop-blender.ts"
import { mislabelLightLinking } from "./mislabel-light-linking.ts"

const RUN_DEADLINE_MS = 1_800_000
setDefaultTimeout(RUN_DEADLINE_MS)

/** Linked files, and one file with many kinds of data. The desktop build creates them. */
const FILE = { INNER: "C", MIDDLE: "B", OUTER: "A", VARIED: "varied" } as const
const FILES = Object.values(FILE)
const COLLIDING = "colliding"
const MISLABELED_LIGHT_LINKING = "mislabeled-light-linking"

mkdirSync(workRoot, { recursive: true })
const directory = mkdtempSync(resolve(workRoot, "corpus-"))
const pool = new SessionPool(1, RUN_DEADLINE_MS, directory)

function scriptArguments(script: string, args: readonly string[]): readonly string[] {
  const start = ["--background", "--factory-startup", "--python-exit-code", "1", "--python"]
  return start.concat(join(directory, script), "--", directory, args)
}

async function runWaffleBlender(script: string, args: readonly string[]): Promise<string> {
  const log = join(directory, "waffle.log")
  const { code, ending } = await pool.run({ args: scriptArguments(script, args), cwd: "/tmp", log })
  const output = readFileSync(log, "utf8")
  assert.equal(code, 0, `${script}: ${ending}\n${output}`)
  return output
}

/** Open files and compare them with a fingerprint: `name` with its own, or `name=other`. */
function sameContents(names: readonly string[]): readonly string[] {
  return names.map((name) => (name.includes("=") ? name : `${name}=${name}`))
}

beforeAll(async () => {
  for (const script of ["fingerprint.py", "make.py", "check.py", "edit.py", "undo.py"]) {
    cpSync(join(import.meta.dirname, script), join(directory, script))
  }
  await runDesktopBlender(scriptArguments("make.py", []))
  const varied = Bun.zstdDecompressSync(readFileSync(join(directory, `${FILE.VARIED}.blend`)))
  writeFileSync(join(directory, `${COLLIDING}.blend`), collidePointers(varied))
  writeFileSync(join(directory, `${MISLABELED_LIGHT_LINKING}.blend`), mislabelLightLinking(varied))
})

afterAll(() => {
  pool.dispose()
  rmSync(directory, { recursive: true, force: true })
})

describe(".blend files shared with the desktop build", () => {
  test("a file with colliding addresses or mislabeled LightLinking means the same to the desktop build", () =>
    runDesktopBlender(
      scriptArguments("check.py", [
        `${COLLIDING}=${FILE.VARIED}`,
        `${MISLABELED_LIGHT_LINKING}=${FILE.VARIED}`,
      ]),
    ))

  test("desktop files, linked libraries, colliding addresses and mislabeled LightLinking read the same here", () =>
    runWaffleBlender(
      "check.py",
      sameContents(FILES).concat(
        `${COLLIDING}=${FILE.VARIED}`,
        `${MISLABELED_LIGHT_LINKING}=${FILE.VARIED}`,
      ),
    ))

  test("both builds reopen the edited files with their pre-save contents", async () => {
    const edited = [FILE.VARIED, COLLIDING, FILE.MIDDLE, FILE.OUTER]
    await runWaffleBlender("edit.py", edited)
    const saved = sameContents(edited.map((name) => `${name}-edited`))
    await runWaffleBlender("check.py", saved)
    await runDesktopBlender(scriptArguments("check.py", saved))
  })

  test("undo and redo restore every batch across 320 edited meshes", async () => {
    const output = await runWaffleBlender("undo.py", [])
    assert.match(output, /Undid and redid 160 steps over 320 edited meshes/)
  })
})
