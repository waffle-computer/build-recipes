import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, test } from "bun:test"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"
import { checkSceneMatrix } from "./check-scenes.ts"
import type { Replay } from "./replay-daemon.ts"

const HERE = import.meta.dirname
const SCRIPTS = ["run-scenes.py", "launch-blender.py", "browser-daemon.ts"]
const RTX = { vendor: "nvidia", architecture: "ampere" }
const RTX_LIST = "native-images/nvidia-ampere.json"
const M1_LIST = "native-images/apple-metal-3.json"
const GUEST = sha256Hex(Buffer.from("a Blender build"))
const WAFFLE_OS = sha256Hex(Buffer.from("a Waffle OS build"))
const BROWSER = "161.0.8219.4"
const RUN_TIMEOUT_MS = 60_000

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scenes-test-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
}

const hashFile = (path: string) => sha256Hex(readFileSync(path))

function readTree(directory: string) {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
  return files
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => [join(parentPath, name), hashFile(join(parentPath, name))])
    .toSorted()
}

/** One finished folder per category, as run-scenes.py leaves them. */
function writeCleanSet(gpu = "nvidia/ampere", list = RTX_LIST, prefix = ""): string[] {
  const { images } = JSON.parse(readFileSync(join(HERE, list), "utf8")) as {
    images: Record<string, unknown>
  }
  const harness = SCRIPTS.concat(list).map((path) => [path, hashFile(join(HERE, path))])
  return Object.keys(images).map((category) => {
    const directory = join(root, `${prefix}${category}`)
    const files = ["summary.json", "telemetry.jsonl", `opengl/${category}/scene.png`]
    for (const file of files) write(join(directory, file), `${category} ${file}`)
    const record = {
      category,
      gpu,
      browserVersion: BROWSER,
      guestSha256: GUEST,
      waffleOsSha256: WAFFLE_OS,
      harness: Object.fromEntries(harness),
      results: Object.fromEntries(files.map((file) => [file, hashFile(join(directory, file))])),
    }
    write(join(directory, "complete.json"), JSON.stringify(record))
    return directory
  })
}

function editRecord(directory: string, before: string, after: string): string {
  const path = join(directory, "complete.json")
  const text = readFileSync(path, "utf8")
  assert.ok(text.includes(before))
  writeFileSync(path, text.replace(before, after))
  return directory
}

const writeM1Set = () => writeCleanSet("apple/metal-3", M1_LIST, "m1-")

const OTHER_HASH = sha256Hex(Buffer.from("something else"))

/** Each case spoils the shadow folder of a clean set. It may add folders. */
const BAD_FOLDERS: Record<string, [(shadow: string) => unknown, RegExp]> = {
  "an interrupted run": [
    (shadow) => rmSync(join(shadow, "complete.json")),
    /^interrupted: no complete\.json$/,
  ],
  "a frame from another run": [
    (shadow) => write(join(shadow, "opengl/shadow/other.png"), "other"),
    /^opengl\/shadow\/other\.png is not in the record$/,
  ],
  "an old summary next to a new record": [
    (shadow) => write(join(shadow, "summary.json"), "an earlier run"),
    /^summary\.json does not match the record$/,
  ],
  "a frame that was not copied": [
    (shadow) => rmSync(join(shadow, "opengl/shadow/scene.png")),
    /^opengl\/shadow\/scene\.png is missing$/,
  ],
  "another script": [
    (shadow) => editRecord(shadow, hashFile(join(HERE, "run-scenes.py")), OTHER_HASH),
    /^run-scenes\.py does not match the record$/,
  ],
  "another list of native images": [
    (shadow) => editRecord(shadow, hashFile(join(HERE, RTX_LIST)), OTHER_HASH),
    /^native-images\/nvidia-ampere\.json does not match the record$/,
  ],
  "another build of Blender": [
    (shadow) => editRecord(shadow, GUEST, OTHER_HASH),
    /^guestSha256 differs between the folders$/,
  ],
  "another build of Waffle OS": [
    (shadow) => editRecord(shadow, WAFFLE_OS, OTHER_HASH),
    /^waffleOsSha256 differs between the folders$/,
  ],
  "another browser on the same GPU": [
    (shadow) => editRecord(shadow, BROWSER, "162.0.0.0"),
    /^browserVersion differs between the folders on nvidia\/ampere$/,
  ],
  "another build of Blender on the other GPU": [
    () => writeM1Set().map((folder) => editRecord(folder, GUEST, OTHER_HASH)),
    /^guestSha256 differs between the folders$/,
  ],
  "another build of Waffle OS on the other GPU": [
    () => writeM1Set().map((folder) => editRecord(folder, WAFFLE_OS, OTHER_HASH)),
    /^waffleOsSha256 differs between the folders$/,
  ],
  "two finished folders for a category": [
    (shadow) => {
      cpSync(shadow, `${shadow}-again`, { recursive: true })
      return [`${shadow}-again`]
    },
    /^more than one finished folder for shadow on nvidia\/ampere$/,
  ],
}

for (const [name, [spoil, reason]] of Object.entries(BAD_FOLDERS)) {
  test(`the folder check refuses ${name}`, () => {
    const clean = writeCleanSet()
    const spoiled = spoil(join(root, "shadow"))
    const added = Array.isArray(spoiled) ? (spoiled as string[]) : []
    const { folders, problems } = checkSceneMatrix(clean.concat(added))
    assert.equal(folders.length, clean.length + added.length, "every folder is reported")
    assert.notEqual(problems.length, 0)
    const reasons = folders.flatMap((folder) => folder.problems).concat(problems)
    assert.ok(
      reasons.some((text) => reason.test(text)),
      reasons.join("\n"),
    )
  })
}

test("the folder check accepts another browser on the other GPU", () => {
  const m1 = writeM1Set().map((folder) => editRecord(folder, BROWSER, "162.0.0.0"))
  assert.deepEqual(checkSceneMatrix(writeCleanSet().concat(m1)).problems, [])
})

test("the folder check refuses a set without one category", () => {
  const directories = writeCleanSet().filter((directory) => !directory.endsWith("/shadow"))
  const { problems } = checkSceneMatrix(directories)
  assert.deepEqual(problems, ["no accepted folder for shadow on nvidia/ampere"])
})

test("the folder check accepts 27 clean folders and reports an interrupted one", () => {
  const directories = writeCleanSet()
  assert.equal(directories.length, 27)
  const interrupted = join(root, "shadow-interrupted")
  mkdirSync(interrupted)
  const { folders, problems } = checkSceneMatrix(directories.concat(interrupted))
  assert.deepEqual(problems, [])
  const rejected = folders.filter((folder) => folder.problems.length > 0)
  assert.deepEqual(
    rejected.map(({ directory }) => directory),
    [interrupted],
  )
})

const SCENES = ["shadow-soft", "shadow_filter", "shadow_resolution"]

/** Blender's filter: patterns to include, then a hyphen, then patterns to exclude. */
const BLEND_LIST = `
import os
from fnmatch import fnmatch

def blend_list(dirpath, blocklist, filter):
    include, _, exclude = filter.partition("-")
    for name in os.listdir(dirpath):
        scene = os.path.splitext(name)[0]
        if any(fnmatch(scene, pattern) for pattern in exclude.split(":")):
            continue
        if any(fnmatch(scene, pattern) for pattern in (include or "*").split(":")):
            yield os.path.join(dirpath, name)
`
/** Renders and reports the way Blender's test script does. "kill" stops run-scenes.py. */
const TEST_DRIVER = `
import argparse, os, signal, subprocess, sys
from modules.render_report import blend_list

BLOCKLIST, BLOCKLIST_OPENGL = [], []

def main():
    parser = argparse.ArgumentParser()
    for name in ("--blender", "--testdir", "--outdir"):
        parser.add_argument(name)
    args, _ = parser.parse_known_args()
    if os.environ.get("KILL"):
        os.kill(os.getppid(), signal.SIGKILL)
        return 1
    category = os.path.basename(args.testdir)
    frames = os.path.join(args.outdir, "opengl", category)
    os.makedirs(frames, exist_ok=True)
    lost = 0
    for blend in blend_list(args.testdir, [], os.environ["BLENDER_TEST_FILTER"]):
        scene = os.path.splitext(os.path.basename(blend))[0]
        if scene == os.environ.get("SKIP"):
            continue
        temporary = os.path.join(args.outdir, "opengl", "tmp_" + scene)
        subprocess.run([args.blender, "--background", blend, "-o", temporary, "-f", "1"], check=True)
        if os.path.exists(temporary + "0001.png"):
            os.replace(temporary + "0001.png", os.path.join(frames, scene + ".png"))
            print(f"[       OK ] {scene}")
            continue
        lost = 1
        print(f"No render result file found\\n[ FAILED   ] {temporary}0001.png")
        print(f"[ FAILED   ] {scene}")
    return lost

if __name__ == "__main__":
    sys.exit(main())
`

/** A copy of the scripts with two scenes to render, and replacements for bun and oiiotool. */
function stageRun() {
  const scripts = join(root, "scripts")
  mkdirSync(scripts)
  for (const script of SCRIPTS) copyFileSync(join(HERE, script), join(scripts, script))
  const native = join(root, "native")
  for (const scene of SCENES) {
    write(join(native, "shadow", `${scene}.png`), scene)
    write(join(root, "blender/tests/files/render/shadow", `${scene}.blend`), scene)
  }
  cpSync(native, join(root, "frames"), { recursive: true })
  const images = SCENES.map((scene) => [scene, sha256Hex(Buffer.from(scene))])
  const list = { images: { shadow: Object.fromEntries(images) } }
  write(join(scripts, RTX_LIST), JSON.stringify(list))
  write(join(root, "blender/tests/python/eevee_render_tests.py"), TEST_DRIVER)
  write(join(root, "blender/tests/python/modules/render_report.py"), BLEND_LIST)
  const daemon = `exec '${process.execPath}' '${join(HERE, "replay-daemon.ts")}' "$@"`
  write(join(root, "bin/bun"), `#!/bin/sh\n${daemon}\n`, 0o755)
  write(join(root, "bin/oiiotool"), '#!/bin/sh\ncmp "$1" "$2"\n', 0o755)
  return { native, output: join(root, "output"), shadow: join(native, "shadow") }
}

interface RunOptions {
  readonly output: string
  readonly categories?: readonly string[]
  readonly replay?: Partial<Replay>
  readonly kill?: boolean
  /** A scene Blender's script leaves out without a word. */
  readonly skip?: string
}

function runScenes({
  output,
  categories = ["shadow"],
  replay = {},
  kill = false,
  skip = "",
}: RunOptions) {
  const frames = join(root, "frames")
  const config: Replay = { gpu: RTX, guestSha256: GUEST, frames, ...replay }
  write(join(root, "replay.json"), JSON.stringify(config))
  const directories = {
    "--output": output,
    "--native": join(root, "native"),
    "--install": root,
    "--blender-source": join(root, "blender"),
    "--waffle-os": root,
  }
  const script = join(root, "scripts/run-scenes.py")
  const { stderr } = spawnSync(
    "python3",
    ["-B", script].concat(categories, Object.entries(directories).flat()),
    {
      encoding: "utf8",
      timeout: RUN_TIMEOUT_MS,
      env: {
        ...process.env,
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        REPLAY: join(root, "replay.json"),
        KILL: kill ? "1" : "",
        SKIP: skip,
      },
    },
  )
  return stderr
}

type Stage = ReturnType<typeof stageRun>

/** Each case prepares a run that must stop without a completion record. */
const REFUSED_RUNS: Record<string, [(stage: Stage) => Partial<RunOptions> | void, RegExp]> = {
  "an output folder with results": [
    ({ output }) => write(join(output, "summary.json"), "earlier"),
    /is not empty/,
  ],
  "the native images as output": [({ native }) => ({ output: native }), /is not empty/],
  "a link to the native images as output": [
    ({ native, output }) => symlinkSync(native, output),
    /is not empty/,
  ],
  "an output folder inside the native images": [
    ({ native }) => ({ output: join(native, "output") }),
    /is inside the native images/,
  ],
  "a native image under another name": [
    ({ shadow }) => {
      copyFileSync(join(shadow, "shadow_filter.png"), join(shadow, "shadow_min_pool_size.png"))
      rmSync(join(shadow, "shadow_filter.png"))
    },
    /missing shadow_filter, unexpected shadow_min_pool_size/,
  ],
  "a changed native image": [
    ({ shadow }) => write(join(shadow, "shadow_filter.png"), "changed"),
    /changed shadow_filter/,
  ],
  "a native image overwritten during the run": [
    ({ shadow }) => ({ replay: { overwritten: join(shadow, "shadow_filter.png") } }),
    /changed shadow_filter/,
  ],
  "two categories": [() => ({ categories: ["shadow", "hair"] }), /unrecognized arguments: hair/],
  "a GPU without native images": [
    () => ({ replay: { gpu: { vendor: "intel", architecture: "xe" } } }),
    /No native images are listed for intel\/xe/,
  ],
  "a scene without a result": [
    () => ({ skip: "shadow_filter" }),
    /reported no result for shadow_filter/,
  ],
  "a killed script": [() => ({ kill: true }), /^$/],
}

for (const [name, [prepare, reason]] of Object.entries(REFUSED_RUNS)) {
  test(`the script leaves no record after ${name}`, () => {
    const stage = stageRun()
    const options: RunOptions = { output: stage.output, ...prepare(stage) }
    const before = readTree(stage.native)
    const earlier = existsSync(options.output) ? readTree(options.output) : []
    assert.match(runScenes(options), reason)
    assert.equal(existsSync(join(options.output, "complete.json")), false)
    const rendered = Boolean(options.replay?.overwritten ?? options.skip)
    assert.equal(existsSync(join(options.output, "telemetry.jsonl")), rendered)
    if (earlier.length > 0) assert.deepEqual(readTree(options.output), earlier)
    if (!options.replay?.overwritten) assert.deepEqual(readTree(stage.native), before)
  })
}

test("the script records a category with a lost render, and the folder check can read it", () => {
  const { output } = stageRun()
  rmSync(join(root, "frames/shadow/shadow_filter.png"))
  assert.equal(runScenes({ output }), "")
  const summary = JSON.parse(readFileSync(join(output, "summary.json"), "utf8"))
  const [{ exitCode, vsReference, vsNative526 }] = summary.categories
  assert.equal(exitCode, 1)
  assert.deepEqual(vsReference.failedTests, ["shadow_filter"])
  assert.deepEqual(vsReference.noOutputTests, ["shadow_filter"])
  assert.deepEqual(vsReference.passedTests, ["shadow-soft", "shadow_resolution"])
  assert.equal(vsNative526.passed, 2)
  const [folder] = checkSceneMatrix([output]).folders
  // The staged copy has its own short list. Everything else is the repository's.
  assert.deepEqual(folder?.problems, [`${RTX_LIST} does not match the record`])
  assert.equal(Object.keys(folder?.record?.results ?? {}).length, 4)
})
