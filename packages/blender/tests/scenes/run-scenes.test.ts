import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  appendFileSync,
  copyFileSync,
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
import { afterEach, beforeEach, setDefaultTimeout, test } from "bun:test"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"
import { pinnedBlenderArchives } from "../../../../tools/offline/upstream-archives.ts"
import { readBlenderLock, repoRoot } from "../../scripts/lock.ts"
import { checkSceneMatrix } from "./check-scenes.ts"
import type { Fault, Replay } from "./stand-in-browser.ts"

const HERE = import.meta.dirname
const RTX = { vendor: "nvidia", architecture: "ampere" }
const RTX_LIST = "native-images/nvidia-ampere.json"
const PROBE = "gpu_info"
const SCENES = ["shadow-soft", "shadow_filter", "shadow_resolution"]
const RENDER = "tests/files/render/shadow"
const DRIVER_MODULES = ["colored_print", "global_report", "gpu_info", "render_report"]
const RUN_TIMEOUT_MS = 60_000
setDefaultTimeout(RUN_TIMEOUT_MS)

/** Blender's filter: patterns to include, then a hyphen, then patterns to exclude. */
const BLEND_LIST = `
import os
from fnmatch import fnmatch

def blend_list(dirpath, blocklist, filter):
    include, _, exclude = filter.partition("-")
    for name in os.listdir(dirpath):
        scene, suffix = os.path.splitext(name)
        if suffix != ".blend" or any(fnmatch(scene, pattern) for pattern in exclude.split(":")):
            continue
        if any(fnmatch(scene, pattern) for pattern in (include or "*").split(":")):
            yield os.path.join(dirpath, name)
`

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scenes test-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const at = (...parts: readonly string[]) => join(root, ...parts)
const hash = (text: string) => sha256Hex(Buffer.from(text))

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
}

/** Every file in a directory with its hash, as `sha256sum` prints them. */
function hashTree(directory: string, prefix = ""): string[] {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name))
  return files
    .map((path) => [`${prefix}${path.slice(directory.length + 1)}`, readFileSync(path)] as const)
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([path, bytes]) => `${sha256Hex(bytes)}  ${path}\n`)
}

/** The scripts with three scenes to render, and replacements for Blender, bun and oiiotool. */
function stageRun(scenes: readonly string[] = SCENES) {
  for (const script of ["run-scenes.py", "launch-blender.py", "browser-daemon.ts", "wink-log.ts"]) {
    mkdirSync(at("scripts"), { recursive: true })
    copyFileSync(join(HERE, script), at("scripts", script))
  }
  for (const scene of scenes) {
    write(at("native/shadow", `${scene}.png`), scene)
    write(at("frames/shadow", `${scene}.png`), scene)
    write(at("blender", RENDER, `${scene}.blend`), scene)
    write(at("blender", RENDER, "eevee_renders", `${scene}.png`), scene)
  }
  const images = scenes.map((scene) => [scene, hash(scene)])
  write(at("scripts", RTX_LIST), JSON.stringify({ images: { shadow: Object.fromEntries(images) } }))

  const python = at("blender/tests/python")
  for (const name of DRIVER_MODULES) write(join(python, "modules", `${name}.py`), "")
  write(join(python, "modules/render_report.py"), BLEND_LIST)
  copyFileSync(join(HERE, "stand-in-driver.py"), join(python, "eevee_render_tests.py"))
  const inputs = hashTree(at("blender", RENDER), `${RENDER}/`).concat(
    hashTree(python, "tests/python/"),
  )
  const categories = { shadow: hash(inputs.join("")) }
  write(at("scripts/test-inputs.json"), JSON.stringify({ categories }))

  write(at("install/blender.wasm"), "a Blender build")
  write(at("install/blender.receipt.json"), "{}")
  write(at("install/usr/lib/file"), "an installed file")
  write(at("waffle-os/package.json"), "{}")
  write(at("waffle-os/dist/index.html"), "a Waffle OS build")
  const playwright = at("waffle-os/node_modules/playwright-core")
  write(join(playwright, "package.json"), '{ "main": "index.ts" }')
  write(join(playwright, "index.ts"), `export * from "${join(HERE, "stand-in-browser.ts")}"`)
  const names = "session, visibleLines, desktopSnapshot"
  for (const name of ["browser-1.js", "desktop-1.js"]) {
    write(at("assets", name), `export const { ${names} } = globalThis.standIn`)
  }
  // The daemon imports from the repository, so its original runs in place of the copy.
  const daemon = `shift 2; exec '${process.execPath}' '${join(HERE, "browser-daemon.ts")}' "$@"`
  write(at("bin/bun"), `#!/bin/sh\n${daemon}\n`, 0o755)
  const oiiotool = `exec python3 -B '${join(HERE, "stand-in-oiiotool.py")}' "$@"`
  write(at("bin/oiiotool"), `#!/bin/sh\n${oiiotool}\n`, 0o755)
  return { native: at("native"), shadow: at("native/shadow"), scenes: at("blender", RENDER) }
}

interface RunOptions {
  readonly output?: string
  readonly categories?: readonly string[]
  readonly replay?: Partial<Replay>
  readonly env?: Readonly<Record<string, string>>
}

function runScenes(options: RunOptions) {
  const { output = at("output"), categories = ["shadow"], replay = {}, env = {} } = options
  write(at("replay.json"), JSON.stringify({ gpu: RTX, frames: at("frames"), ...replay }))
  const directories = {
    "--output": output,
    "--native": at("native"),
    "--install": at("install"),
    "--blender-source": at("blender"),
    "--waffle-os": at("waffle-os"),
  }
  const args = ["-B", at("scripts/run-scenes.py")].concat(
    categories,
    Object.entries(directories).flat(),
  )
  const { stderr, stdout, status } = spawnSync("python3", args, {
    encoding: "utf8",
    timeout: RUN_TIMEOUT_MS,
    env: {
      ...process.env,
      ...env,
      PATH: `${at("bin")}:${process.env.PATH}`,
      REPLAY: at("replay.json"),
    },
  })
  return { stderr, status, unfinished: /^Rendering into (.*)\. If/m.exec(stdout)?.[1] }
}

function readSummary(output = at("output")) {
  const summary = JSON.parse(readFileSync(join(output, "summary.json"), "utf8"))
  return summary.categories[0]
}

type Stage = ReturnType<typeof stageRun>
type Prepare = (stage: Stage) => RunOptions | void

/** After the last comparison with a native image, do something to a frame that already passed. */
const afterScoring = (action: string) => ({
  SPOIL: `case "$2" in */shadow_resolution.png) cd "$(dirname "$2")"; ${action};; esac`,
})

/** Each case must stop before it writes anything. */
const REFUSED: Record<string, [Prepare, RegExp]> = {
  "an output folder with results": [() => write(at("output/summary.json"), "old"), /is not empty/],
  "the native images as output": [({ native }) => ({ output: native }), /is not empty/],
  "a link to the native images as output": [
    ({ native }) => symlinkSync(native, at("output")),
    /is not empty/,
  ],
  "an output folder inside the native images": [
    ({ native }) => ({ output: join(native, "output") }),
    /is inside the native images/,
  ],
  "two categories": [() => ({ categories: ["shadow", "hair"] }), /unrecognized arguments: hair/],
  "an incomplete copy of the scenes": [
    ({ scenes }) => rmSync(join(scenes, "shadow_filter.blend")),
    /does not hold the pinned test files for shadow/,
  ],
  "another reference image": [
    ({ scenes }) => write(join(scenes, "eevee_renders/shadow_filter.png"), "changed"),
    /does not hold the pinned test files for shadow/,
  ],
  "another version of Blender's test script": [
    () => appendFileSync(at("blender/tests/python/eevee_render_tests.py"), "# changed"),
    /does not hold the pinned test files for shadow/,
  ],
}

/** Each case must leave an unfinished folder without a record. */
const INTERRUPTED: Record<string, [Prepare, RegExp]> = {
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
  "a GPU without native images": [
    () => ({ replay: { gpu: { vendor: "intel", architecture: "xe" } } }),
    /No native images are listed for intel\/xe/,
  ],
  "a native image overwritten during the run": [
    ({ shadow }) => ({ replay: { whileRendering: [join(shadow, "shadow_filter.png")] } }),
    /changed shadow_filter/,
  ],
  "a reference image overwritten during the run": [
    ({ scenes }) => ({
      replay: { whileRendering: [join(scenes, "eevee_renders/shadow_filter.png")] },
    }),
    /does not hold the pinned test files for shadow/,
  ],
  "a frame replaced after it was scored": [
    () => ({ env: afterScoring("echo other > shadow_filter.png") }),
    /The frames of shadow_filter changed after they rendered/,
  ],
  "a frame deleted after it was scored": [
    () => ({ env: afterScoring("rm shadow_filter.png") }),
    /The frames of shadow_filter changed after they rendered/,
  ],
  "a comparison that Blender's script decided differently": [
    () => {
      write(at("frames/shadow/shadow_filter.png"), "a wrong frame")
      return { env: { OVERLOOK: "shadow_filter" } }
    },
    /does not agree with the comparison of shadow_filter$/m,
  ],
  "failing pixels that could not all be found": [
    () => {
      write(at("frames/shadow/shadow_filter.png"), "shadow_other!")
      return { env: { LOSE_PIXELS: "1" } }
    },
    /shadow_filter has 6 failing pixels, but 5 were found/,
  ],
  "a scene without a result": [
    () => ({ env: { SKIP: "shadow_filter" } }),
    /reported no result for shadow_filter/,
  ],
  "an abandoned launch": [
    () => ({
      replay: { fault: { at: PROBE, kind: "wait" } },
      env: { ABANDON_PROBE: "1" },
    }),
    /The browser stopped during the run/,
  ],
  "a page crash during the GPU probe": [
    () => ({ replay: { fault: { at: PROBE, kind: "crash" } } }),
    /The browser stopped during the run/,
  ],
  "a page crash during a scene": [
    () => ({ replay: { fault: { at: "shadow_filter", kind: "crash" } } }),
    /The browser stopped during the run/,
  ],
  "a GPU probe that never reached the browser": [
    () => ({ env: { LOSE_LAUNCH: "1" } }),
    /never asked for the GPU/,
  ],
  "a launch that never reached the browser": [
    () => ({ env: { LOSE_LAUNCH: "2" } }),
    /never asked to render shadow-soft$/m,
  ],
  "a retry that never reached the browser": [
    () => ({
      replay: { fault: { at: "shadow_filter", kind: "late" } },
      env: { LOSE_LAUNCH: "3" },
    }),
    /reported crashes of \['shadow_filter', 'shadow_resolution'\], but the browser had \['shadow_filter'\]/,
  ],
  "a launcher that was killed after a launch with a missing frame": [
    () => {
      rmSync(at("frames/shadow/shadow-soft.png"))
      return { env: { LOSE_ANSWER: "2" } }
    },
    /reported crashes of \['shadow-soft'\], but the browser had \[\]/,
  ],
  "a retry that was killed as well": [
    () => {
      rmSync(at("frames/shadow/shadow-soft.png"))
      return { env: { LOSE_ANSWER: "2", LOSE_LAUNCH: "3" } }
    },
    /reported crashes of \['shadow-soft', 'shadow_filter'\], but the browser had \[\]/,
  ],
  "a timeout that brought up another GPU": [
    () => ({
      replay: {
        fault: { at: PROBE, kind: "late" },
        reopened: { gpu: { vendor: "intel", architecture: "xe" } },
      },
    }),
    /The browser stopped during the run/,
  ],
  "a timeout that brought up another browser version": [
    () => ({
      replay: { fault: { at: PROBE, kind: "late" }, reopened: { version: "162.0.0.0" } },
    }),
    /The browser stopped during the run/,
  ],
  "a killed script": [() => ({ env: { KILL: "1" } }), /^$/],
}

function findRecords() {
  return hashTree(root).filter((line) => line.includes("complete.json"))
}

for (const [name, [prepare, reason]] of Object.entries(REFUSED)) {
  test(`the script refuses ${name} and writes nothing`, () => {
    const options = prepare(stageRun()) ?? {}
    const before = hashTree(root)
    const { stderr, unfinished } = runScenes(options)
    assert.match(stderr, reason)
    assert.equal(unfinished, undefined)
    const after = hashTree(root).filter((line) => !line.endsWith("  replay.json\n"))
    assert.deepEqual(after, before)
  })
}

for (const [name, [prepare, reason]] of Object.entries(INTERRUPTED)) {
  test(`the script leaves an interrupted folder after ${name}`, () => {
    const { stderr, unfinished } = runScenes(prepare(stageRun()) ?? {})
    assert.match(stderr, reason)
    assert.deepEqual(findRecords(), [])
    assert.equal(existsSync(at("output")), false)
    assert.equal(checkSceneMatrix([unfinished!]).folders[0]?.interrupted, true)
  })
}

test("the script counts an empty frame as missing after a timeout", () => {
  stageRun()
  write(at("frames/shadow/shadow-soft.png"), "")
  const { stderr } = runScenes({ replay: { fault: { at: "shadow_filter", kind: "late" } } })
  assert.equal(stderr, "")
  const { vsReference, telemetry } = readSummary()
  assert.equal(telemetry.timedOut, 1)
  assert.deepEqual(vsReference.crashedTests, ["shadow-soft"])
  assert.deepEqual(vsReference.passedTests, ["shadow_filter", "shadow_resolution"])
})

test("the script records a category with a lost render, and the folder check can read it", () => {
  stageRun()
  rmSync(at("frames/shadow/shadow_filter.png"))
  const { stderr, unfinished } = runScenes({})
  assert.equal(stderr, "")
  assert.equal(existsSync(unfinished!), false)
  assert.match(readFileSync(at("report.html"), "utf8"), /<a href="output\/opengl\/report\.html">/)
  const { exitCode, vsReference, comparisons, telemetry } = readSummary()
  assert.equal(exitCode, 1)
  assert.deepEqual(vsReference.failedTests, ["shadow_filter"])
  assert.deepEqual(vsReference.noOutputTests, ["shadow_filter"])
  assert.deepEqual(vsReference.passedTests, ["shadow-soft", "shadow_resolution"])
  assert.deepEqual(Object.keys(comparisons), ["shadow-soft", "shadow_resolution"])
  assert.equal(telemetry.invocations, 2, "the GPU probe and the scenes")
  const [folder] = checkSceneMatrix([at("output")]).folders
  // The staged copy has its own short lists. Everything else is the repository's.
  assert.deepEqual(folder?.problems, [
    "test-inputs.json does not match the record",
    `${RTX_LIST} does not match the record`,
  ])
  assert.equal(Object.keys(folder?.record?.results ?? {}).length, 4)
})

/** Lines as a release build of Wink prints them at its default log level. */
const WINK_LINES = [
  "wink-gl: warning: draw declined (no alias for fragment image 0 at r16g16b16a16_unorm over r16g16b16a16_uint)",
  "wink-gl: warning: dispatch declined (grid 70000x1x1 exceeds device limit 65535)",
  "wink-gl: warning: sampler view refused (shape or format) format=rgtc1_snorm texture=rgtc1_unorm target=2->2 levels=0..0 layers=0..0",
  "wink-gl: warning: unfilled draw declined (topology 4 mode 1); drawn filled",
  "wink-gl: error: draw objects pipeline=ok view=ok encoder=ok bind=failed",
  "wink: WebGPU error (type=2): No pipeline set.",
]

test("the script counts what the driver lost, per time Blender started", () => {
  stageRun()
  assert.equal(runScenes({ replay: { printed: `${WINK_LINES.join("\n")}\n` } }).stderr, "")
  const { invocations, drawDeclined, bindFailed, webgpuErrors } = readSummary().telemetry
  assert.equal(invocations, 2)
  assert.deepEqual(
    { drawDeclined, bindFailed, webgpuErrors },
    {
      drawDeclined: 8,
      bindFailed: 2,
      webgpuErrors: 2,
    },
  )
})

test("the script records which pixels differ from the reference and the native image", () => {
  const { shadow } = stageRun()
  write(at("frames/shadow/shadow_filter.png"), "shadow.filteR")
  write(join(shadow, "shadow_filter.png"), "Shadow_filter")
  const list = JSON.parse(readFileSync(at("scripts", RTX_LIST), "utf8"))
  list.images.shadow.shadow_filter = hash("Shadow_filter")
  delete list.images.shadow.shadow_resolution
  rmSync(join(shadow, "shadow_resolution.png"))
  write(at("scripts", RTX_LIST), JSON.stringify(list))
  const env = { ALLOWED_PIXELS: "2", OVERLOOK: "shadow_filter" }
  assert.equal(runScenes({ env }).stderr, "")
  const { comparisons, vsReference } = readSummary()
  assert.deepEqual(comparisons.shadow_filter, {
    reference: {
      image: hash("shadow_filter"),
      incomparable: null,
      passed: true,
      maxError: 0.5,
      failingPixels: 2,
      failingPixelsSha256: hash("6 0\n12 0\n"),
    },
    native: {
      image: hash("Shadow_filter"),
      incomparable: null,
      passed: false,
      maxError: 0.5,
      failingPixels: 3,
      failingPixelsSha256: hash("0 0\n6 0\n12 0\n"),
    },
  })
  assert.equal(comparisons.shadow_resolution.native, null)
  assert.deepEqual(vsReference.passedTests, SCENES)
})

const EXPECTED_SHAPE = "the image is 13x1+0+0 with 4 channels"

/** Frames of shadow_filter that no image can be compared with, and the recorded reason. */
const INCOMPARABLE: Record<string, [frame: string, reason: string]> = {
  "a cropped frame": ["shadow_filte", `the frame is 12x1+0+0 with 4 channels, ${EXPECTED_SHAPE}`],
  "a frame with black pixels past the edge": [
    "shadow_filter\0\0",
    `the frame is 15x1+0+0 with 4 channels, ${EXPECTED_SHAPE}`,
  ],
  "a frame with another channel count": [
    "RGBdow_filter",
    `the frame is 13x1+0+0 with 3 channels, ${EXPECTED_SHAPE}`,
  ],
  "a frame that cannot be read": ["BADdow_filter", "the frame cannot be read"],
}

for (const [name, [frame, reason]] of Object.entries(INCOMPARABLE)) {
  for (const verdict of ["failed", "passed"]) {
    test(`the script fails ${name} that Blender's script ${verdict}`, () => {
      stageRun()
      write(at("frames/shadow/shadow_filter.png"), frame)
      const env = { OVERLOOK: verdict === "passed" ? "shadow_filter" : "" }
      assert.equal(runScenes({ env }).stderr.replace(/^oiiotool ERROR: .*\n/gm, ""), "")
      const { comparisons, vsReference } = readSummary()
      assert.equal(vsReference[`${verdict}Tests`].includes("shadow_filter"), true)
      const failed = {
        image: hash("shadow_filter"),
        incomparable: reason,
        passed: false,
        maxError: null,
        failingPixels: 0,
        failingPixelsSha256: hash(""),
      }
      assert.deepEqual(comparisons.shadow_filter, { reference: failed, native: failed })
    })
  }
}

const REPORT_PAGES = ["report.html", "output/opengl/report.html"]

test("the HTML report of a single batch has no note", () => {
  stageRun()
  assert.equal(runScenes({}).stderr, "")
  for (const page of REPORT_PAGES) {
    assert.doesNotMatch(readFileSync(at(page), "utf8"), /last batch/)
  }
})

test("the HTML report says that it covers only the last of several batches", () => {
  const scenes = SCENES.concat("shadow_a", "shadow_b", "shadow_c")
  stageRun(scenes)
  assert.equal(runScenes({}).stderr, "")
  assert.equal(readSummary().vsReference.passed, scenes.length)
  for (const page of REPORT_PAGES) {
    assert.match(readFileSync(at(page), "utf8"), /<\/h1>\n<p>This page covers only the last batch/)
  }
})

test("the script ignores settings for Blender's own test runs", () => {
  const { scenes } = stageRun()
  write(at("frames/shadow/shadow_filter.png"), "a wrong frame")
  const { stderr } = runScenes({ env: { BLENDER_TEST_UPDATE: "1", BLENDER_TEST_COLOR: "1" } })
  assert.equal(stderr, "")
  assert.equal(
    readFileSync(join(scenes, "eevee_renders/shadow_filter.png"), "utf8"),
    "shadow_filter",
  )
})

test("the record names the files that were served, not what replaced them", () => {
  stageRun()
  const resources = hashTree(at("install/usr")).concat(`${hash("{}")}  receipt\n`)
  const waffleOs = hashTree(at("waffle-os/dist"))
  const replaced = ["install/blender.wasm", "install/usr/lib/file", "waffle-os/dist/index.html"]
  const { stderr } = runScenes({ replay: { whileStarting: replaced.map((path) => at(path)) } })
  assert.equal(stderr, "")
  const record = JSON.parse(readFileSync(at("output/complete.json"), "utf8"))
  assert.equal(readFileSync(at("replay.json.program"), "utf8"), "a Blender build")
  assert.equal(record.guestSha256, hash("a Blender build"))
  assert.equal(record.resourcesSha256, hash(resources.join("")))
  assert.equal(record.waffleOsSha256, hash(waffleOs.join("")))
  assert.equal(record.oiiotoolVersion, "3.1.12.1")
})

/** A launch that reaches the deadline is a result. Blender's script then renders what is missing. */
const DEADLINES: Record<string, { readonly kind: Fault; readonly crashed: string }> = {
  "a page that stops answering": { kind: "stall", crashed: "shadow-soft" },
  "an answer after the deadline": { kind: "late", crashed: "shadow_filter" },
}

for (const [name, { kind, crashed }] of Object.entries(DEADLINES)) {
  test(`the script records ${name} as a timeout and goes on in a new browser`, () => {
    stageRun()
    const { stderr } = runScenes({ replay: { fault: { at: "shadow_filter", kind } } })
    assert.equal(stderr, "")
    const { vsReference, telemetry } = readSummary()
    assert.equal(telemetry.timedOut, 1)
    assert.equal(telemetry.invocations, 3)
    assert.deepEqual(vsReference.crashedTests, [crashed])
    assert.equal(vsReference.passed, 2)
    assert.equal(readFileSync(at("replay.json.browsers"), "utf8"), "opened\nopened\n")
  })
}

test("the script counts only the crashes that Blender's test script reports", () => {
  stageRun()
  const exit = { fault: { at: "shadow_filter", kind: "exit" } } as const
  assert.equal(runScenes({ replay: exit }).stderr, "", "Blender printed the words in a line")
  assert.deepEqual(readSummary().vsReference.crashedTests, ["shadow_filter"])

  rmSync(at("frames/shadow/shadow_filter.png"))
  const output = at("Crash running Blender repro/output")
  assert.equal(runScenes({ output }).stderr, "", "the path of a missing frame has the words")
  const { crashedTests, noOutputTests } = readSummary(output).vsReference
  assert.deepEqual([crashedTests, noOutputTests], [[], ["shadow_filter"]])
})

test("the script records a crash of Blender and renders what is missing", () => {
  stageRun()
  const { stderr } = runScenes({ replay: { fault: { at: "shadow_filter", kind: "exit" } } })
  assert.equal(stderr, "")
  const { vsReference, telemetry } = readSummary()
  assert.equal(telemetry.timedOut, 0)
  assert.equal(telemetry.invocations, 3)
  assert.deepEqual(vsReference.crashedTests, ["shadow_filter"])
  assert.equal(vsReference.passed, 2)
})

/** Prints the limits Blender's script sets for each category, then those of run-scenes.py. */
const READ_LIMITS = `
import json, runpy, sys

sys.path.insert(0, sys.argv[1])
import eevee_render_tests as blender

class Report:
    def __init__(self, *_, **__): pass
    def set_fail_percent(self, percent): self.percent = percent
    def set_fail_threshold(self, threshold): self.threshold = threshold
    def run(self, *_, **__): return True
    def __getattr__(self, _): return lambda *_: None

ours = runpy.run_path(sys.argv[2])
created = []
blender.EEVEEReport = lambda *_, **__: created.append(Report()) or created[-1]
blender.render_report.get_gpu_device_vendor = lambda _: "SOFTWARE"
for category in sys.argv[3:]:
    sys.argv = ["", "--blender=x", f"--testdir={category}", "--outdir=x", "--oiiotool=x"]
    sys.argv.append("--gpu-backend=opengl")
    try:
        blender.main()
    except SystemExit:
        pass
    percent, difference = ours["LIMITS"].get(category, ours["DEFAULT_LIMITS"])
    theirs = [created[-1].percent, created[-1].threshold]
    print(json.dumps([category, theirs, [percent, difference / 255]]))
`

const archives = process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR

/** Blender's real test script. Returns its directory. */
function unpackBlenderTests(): string {
  const source = pinnedBlenderArchives(repoRoot).find(({ label }) => label === "blender/blender")!
  const python = `blender-${readBlenderLock().version}/tests/python`
  const files = ["eevee_render_tests.py", "modules"].map((name) => `${python}/${name}`)
  execFileSync("tar", ["-xJf", join(archives!, `${source.sha256}.archive`), "-C", root, ...files])
  return at(python)
}

const READ_CRASHES = `
import json, runpy, sys
script, report = runpy.run_path(sys.argv[1]), sys.stdin.read()
print(json.dumps([script["CRASH"].findall(report), script["read_report"](report)["crashedTests"]]))
`

/** The crashes run-scenes.py compares with the browser's launches, and those it records. */
function readCrashes(report: string): unknown {
  const args = ["-B", "-c", READ_CRASHES, join(HERE, "run-scenes.py")]
  return JSON.parse(execFileSync("python3", args, { encoding: "utf8", input: report }))
}

test("a crash is read only from a line that Blender's test script begins with it", () => {
  const failed = "[ FAILED   ] shadow_filter\n"
  assert.deepEqual(readCrashes(`Error: Crash running Blender\n${failed}`), [[], []])
  const crashed = ["shadow_filter"]
  assert.deepEqual(readCrashes(` Crash running Blender\n${failed}`), [crashed, crashed])
})

test.skipIf(!archives)("crashes are read from what Blender's test script prints", () => {
  for (const scene of SCENES) write(at("shadow", `${scene}.blend`), "")
  const script = join(unpackBlenderTests(), "eevee_render_tests.py")
  const args = ["-B", script, "--batch", "--blender", "false", "--testdir", at("shadow")]
  const options = ["--outdir", at("out"), "--oiiotool", "false", "--gpu-backend", "opengl"]
  const { stdout } = spawnSync("python3", args.concat(options), { encoding: "utf8" })
  assert.deepEqual(readCrashes(stdout), [SCENES, SCENES])
})

test.skipIf(!archives)("the limits are the ones Blender's test script sets", () => {
  const pinned = JSON.parse(readFileSync(join(HERE, "test-inputs.json"), "utf8"))
  const categories = Object.keys(pinned.categories)
  const args = ["-B", "-c", READ_LIMITS, unpackBlenderTests(), join(HERE, "run-scenes.py")]
  const lines = execFileSync("python3", args.concat(categories), { encoding: "utf8" })
  const limits = lines
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(limits.length, 27)
  for (const [category, theirs, ours] of limits) assert.deepEqual(ours, theirs, category)
})
