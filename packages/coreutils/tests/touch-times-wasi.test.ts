import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  commandRequest,
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const DIR = "/workspace/times"
const OLD = `${DIR}/old`
const LINK = `${DIR}/link`
/** A clock that is ahead by a fraction of a millisecond shows in about every second round. */
const ROUNDS = 300
const NS_PER_SECOND = 1_000_000_000n
const PAST = { atimeNs: 1_000n * NS_PER_SECOND + 5n, mtimeNs: 2_000n * NS_PER_SECOND + 7n }
const decoder = new TextDecoder()

type Root = Awaited<ReturnType<FamilyAcceptanceSession["filesystem"]["root"]>>
interface Scene {
  readonly root: Root
  readonly touch: (...args: string[]) => Promise<void>
}

async function timesOf(root: Root, path: string) {
  const { atimeNs, mtimeNs } = await root.stat(path, { follow: false })
  return { atimeNs, mtimeNs }
}

async function withTouch(run: (scene: Scene) => Promise<void>) {
  const runtime = createRuntime()
  const packages = [loadCoreutilsPrograms({ only: ["ln", "touch"] }).pick("ln", "touch")]
  try {
    await withProgramAcceptance(
      { runtime, packages, launcher: launcherPackage() },
      async (session) => {
        await session.filesystem.mkdirp(DIR)
        await session.filesystem.writeFile(OLD, "kept\n")
        const root = await session.filesystem.root("/")
        const execute = async (...argv: string[]) => {
          const request = commandRequest(argv, DIR, { LC_ALL: "C", TZ: "UTC" })
          const { exit, stderr } = await session.exec(request)
          const label = argv.join(" ")
          assert.deepEqual([exit.kind, exit.code, decoder.decode(stderr)], ["exited", 0, ""], label)
        }
        // Only its owner may set a single time of a link, so a program makes it and not the page.
        await execute("ln", "-s", "old", LINK)
        await run({ root, touch: (...args) => execute("touch", ...args) })
        assert.equal(decoder.decode(await session.filesystem.readFile(OLD)), "kept\n")
      },
    )
  } finally {
    await runtime.dispose()
  }
}

/** Touches a file and makes a new one, over and over, and expects that the new one is never older. */
async function expectOrder(scene: Scene, touchThenMake: (next: string) => Promise<void>) {
  const ahead: bigint[] = []
  for (let round = 0; round < ROUNDS; round += 1) {
    const next = `next-${round}`
    await touchThenMake(next)
    const touched = await timesOf(scene.root, OLD)
    const { mtimeNs } = await timesOf(scene.root, `${DIR}/${next}`)
    assert.equal(touched.atimeNs, touched.mtimeNs)
    if (touched.mtimeNs > mtimeNs) ahead.push(touched.mtimeNs - mtimeNs)
  }
  assert.deepEqual(ahead, [], `${ahead.length} of ${ROUNDS} new files were older`)
}

test("a file made right after touch is never older than the file it touched", async () => {
  await withTouch((scene) => expectOrder(scene, (next) => scene.touch("old", next)))
}, 120_000)

test("a file made right after touch -d now is never older than the file it touched", async () => {
  await withTouch((scene) =>
    expectOrder(scene, async (next) => {
      await scene.touch("-d", "now", "old")
      // With -d, touch would date the new file itself.
      await scene.touch(next)
    }),
  )
}, 120_000)

test("touch -a, -m, -h and -d now set the present on what they name and leave the rest", async () => {
  await withTouch(async ({ root, touch }) => {
    const cases = [
      { flags: ["-a"], path: OLD, other: LINK, set: ["atimeNs"], kept: ["mtimeNs"] },
      { flags: ["-m"], path: OLD, other: LINK, set: ["mtimeNs"], kept: ["atimeNs"] },
      { flags: ["-am"], path: OLD, other: LINK, set: ["atimeNs", "mtimeNs"], kept: [] },
      { flags: ["-d", "now"], path: OLD, other: LINK, set: ["atimeNs", "mtimeNs"], kept: [] },
      { flags: ["-h"], path: LINK, other: OLD, set: ["atimeNs", "mtimeNs"], kept: [] },
      { flags: ["-ha"], path: LINK, other: OLD, set: ["atimeNs"], kept: ["mtimeNs"] },
      { flags: ["-hm"], path: LINK, other: OLD, set: ["mtimeNs"], kept: ["atimeNs"] },
    ] as const
    for (const [index, { flags, path, other, set, kept }] of cases.entries()) {
      const label = flags.join(" ")
      const [before, after] = [`${DIR}/before-${index}`, `${DIR}/after-${index}`]
      for (const target of [OLD, LINK]) await root.setTimes(target, PAST, { follow: false })
      await touch(before)
      await touch(...flags, path)
      await touch(after)
      const times = await timesOf(root, path)
      const earliest = (await timesOf(root, before)).mtimeNs
      const latest = (await timesOf(root, after)).mtimeNs
      for (const time of set)
        assert.ok(earliest <= times[time] && times[time] <= latest, `touch ${label}: ${time}`)
      for (const time of kept) assert.equal(times[time], PAST[time], `touch ${label}: ${time}`)
      assert.deepEqual(await timesOf(root, other), PAST, `touch ${label}: the other file`)
    }
  })
}, 60_000)

test("touch -d, -t and -r set the time that they are given", async () => {
  await withTouch(async ({ root, touch }) => {
    await touch("-d", "@1700000123.25", "old")
    const given = 1_700_000_123n * NS_PER_SECOND + NS_PER_SECOND / 4n
    assert.deepEqual(await timesOf(root, OLD), { atimeNs: given, mtimeNs: given })

    await touch("-t", "200101020304.05", "old")
    const stamp = BigInt(Date.UTC(2001, 0, 2, 3, 4, 5)) * 1_000_000n
    assert.deepEqual(await timesOf(root, OLD), { atimeNs: stamp, mtimeNs: stamp })

    await root.setTimes(OLD, PAST)
    await touch("-r", "old", "copy")
    assert.deepEqual(await timesOf(root, `${DIR}/copy`), PAST)
  })
}, 60_000)
