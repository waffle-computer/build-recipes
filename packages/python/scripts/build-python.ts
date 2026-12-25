import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import {
  hasSysrootOutputs,
  programCOptimizationFlags,
  runtimeBuildInputs,
  stageProgram,
  stripWasmNames,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiCommandPath,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
  type WasiGuestVerification,
} from "@waffle-os/runtime/tooling"
import { verifyLinkedInventoryArtifacts } from "../../../tools/linked-artifacts.ts"
import { PYTHON_REQUIRED_IMPORTS } from "../../../tools/linked-imports/programs.ts"
import { PYTHON_PRODUCER_SCHEMA } from "../../../tools/payloads/python-descriptor.ts"
import { hashTrackedInputs } from "../../../tools/staged-cache/primitives.ts"
import {
  readStaticLibraryLock,
  STATIC_LIBRARY,
  staticLibraryDirectory,
} from "../../../tools/static-libraries.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { createPythonPayload } from "../src/python-payload.ts"
import { BUILD_PREFIX as buildPrefix } from "../src/stdlib-tar.ts"
import { loadAverageCase, selectedStdlibProbeCase } from "../test/cases.ts"
import { installNodeWorkers, liveNodeWorkers, stopNodeWorkers } from "../test/node-worker-host.ts"
import { configSiteArgument, installConfigSite } from "./configure-site.ts"
import {
  combinedPythonNotices,
  preparePythonSource,
  pythonNotices,
  pythonSource,
  sha256,
  verifiedPythonSource,
  writeCombinedPythonNotices,
} from "./python-source.ts"
import { PATCH_LIST, sourcePatches } from "./source-patches.ts"
import {
  archiveName,
  assertPythonProducerReceipt,
  materializePythonPayload,
  producerAssets,
  pythonStartupRouteId,
  stagePythonPayload,
  toReleaseStdlibDescriptor,
  validatePythonPayload,
} from "./stdlib.ts"
import {
  ensurePythonLibraries,
  mapPythonLibraries,
  PYTHON_LIBRARIES,
  pythonLibraryConfigureEnv,
  pythonLibraryPrefixes,
  type PythonLibraryPrefixes,
} from "./static-libraries.ts"
import { auditWaffleSource, type InstalledRuntimeIdentity } from "./waffle-source.ts"

const root = resolve(import.meta.dirname, "..")
export const repositoryRoot = resolve(root, "../..")
export const familyTargetRoot = resolve(root, ".build/python")
export const rawPythonReleaseDir = resolve(repositoryRoot, ".build/python", wasiTarget, "release")
export const defaultProducerDir = resolve(root, ".build/producer")
export const waffleSourceRoot = runtimeBuildInputs().root
export { pythonStartupRouteId, stagePythonPayload, validatePythonPayload }
const commandHarness = wasiCommandPath()
const pythonHost = resolve(import.meta.dirname, "python-host.ts")
export const familyRecipe: WasiBuildRecipe = {
  root: repositoryRoot,
  waffle: waffleSourceRoot,
}

const LOGICAL_PLACEHOLDERS = {
  node: "<node>",
  wasiCommand: "<wasi-command>",
  pythonHost: "<python-host>",
  sdk: "<wasi-sdk>",
  source: "<cpython>",
  sysroot: "<sysroot>",
  processObject: "<waffle-process.o>",
  socketsObject: "<waffle-sockets.o>",
  locksObject: "<waffle-locks.o>",
} as const

/**
 * CPython links the libc profile and two Waffle objects that replace libc.a's failing stubs: the
 * sockets object (musl's resolver and `runtime_net` sockets) and the locks object (`fcntl` record
 * locks, which SQLite takes).
 */
const pythonLinkOptions = { profile: true, sockets: true, locks: true } as const
const ALLOWED_IMPORT_MODULES: ReadonlySet<string> = new Set([
  "wasi_snapshot_preview1",
  "runtime_proc",
  "runtime_fs",
  "runtime_net",
])

export interface NodeRunnerInfo {
  readonly executable: string
  readonly version: string
}

let cachedNodeRunner: NodeRunnerInfo | undefined

/**
 * Resolve the provisioned Node.js executable explicitly rather than trusting `process.execPath`,
 * which points at Bun when this script is launched via `bun`.
 */
export function resolveNodeRunner(env: NodeJS.ProcessEnv = process.env): NodeRunnerInfo {
  const explicit = env.WAFFLE_NODE_BIN
  if (!explicit && cachedNodeRunner) return cachedNodeRunner
  const candidate = explicit ?? "node"
  const raw = execFileSync(candidate, ["-p", "`${process.execPath}\\n${process.version}`"], {
    env: explicit ? env : process.env,
    encoding: "utf8",
  }).trim()
  const [executable, version] = raw.split("\n")
  assert.ok(
    executable && version && version.startsWith("v"),
    `Unexpected Node probe output: ${raw}`,
  )
  assert.ok(
    !executable.toLowerCase().endsWith("/bun"),
    `Expected Node executable, got Bun at ${executable}`,
  )
  const info: NodeRunnerInfo = { executable, version }
  if (!explicit) cachedNodeRunner = info
  return info
}

export function pythonHostRunnerTemplate(nodeExecutable = resolveNodeRunner().executable): string {
  return `${nodeExecutable} ${pythonHost} {CHECKOUT} {ARGV0}`
}

/** The shared recipe's C toolchain: the sysroot and its compile and link flags. */
export interface PythonToolchain {
  readonly sdk: string
  readonly sysroot: string
  readonly processObject: string
  readonly socketsObject: string
  readonly locksObject: string
  readonly libraries: PythonLibraryPrefixes
  readonly cFlags: readonly string[]
  readonly cLinkFlags: readonly string[]
}

function pythonToolchain(
  recipe: WasiBuildRecipe,
  libraries: PythonLibraryPrefixes,
): PythonToolchain {
  return { ...wasiBuildConfiguration(recipe, pythonLinkOptions), libraries }
}

export function pythonBuildRecipe(
  { sdk, sysroot, libraries, cFlags, cLinkFlags }: PythonToolchain,
  env: NodeJS.ProcessEnv = process.env,
  nodeExecutable = resolveNodeRunner(env).executable,
) {
  const nativeEnv: NodeJS.ProcessEnv = {
    ...env,
    WASI_SDK_PATH: sdk,
    SOURCE_DATE_EPOCH: "1792947471",
  }
  delete nativeEnv.CFLAGS
  delete nativeEnv.CPPFLAGS
  delete nativeEnv.LDFLAGS
  const flags = `--target=wasm32-wasip1 --sysroot=${sysroot}`
  const hostEnv: NodeJS.ProcessEnv = {
    ...nativeEnv,
    CFLAGS: [flags].concat(programCOptimizationFlags, cFlags).join(" "),
    CPPFLAGS: flags,
    LDFLAGS: [flags]
      .concat(programCOptimizationFlags, ["-Wl,--max-memory=268435456"], cLinkFlags)
      .join(" "),
    ...pythonLibraryConfigureEnv(libraries),
  }
  return [
    { args: ["configure-build-python", "--", "--config-cache"], env: nativeEnv },
    { args: ["make-build-python"], env: nativeEnv },
    { args: ["pythoninfo-build"], env: nativeEnv },
    {
      args: [
        "configure-host",
        "--host-runner",
        pythonHostRunnerTemplate(nodeExecutable),
        "--",
        "--config-cache",
        // configure turns IPv6 off for every WASI host unless asked; Waffle has AF_INET6.
        "--enable-ipv6",
        // Omit CPython's internal C test extension modules (_test*, _xxtestfuzz, xxsubtype).
        "--disable-test-modules",
        configSiteArgument,
        // wasi-libc exposes wait3/wait4, but WASI's struct rusage ABI only defines ru_utime/ru_stime
        // (omitting ru_nswap and other BSD fields that CPython's Modules/posixmodule.c reads).
        "ac_cv_func_wait3=no",
        "ac_cv_func_wait4=no",
        // forkpty() needs fork(), which this build does not have. configure only tries to link it, and
        // falls back to libutil and libbsd.
        "ac_cv_func_forkpty=no",
        "ac_cv_lib_util_forkpty=no",
        "ac_cv_lib_bsd_forkpty=no",
      ],
      env: hostEnv,
    },
    { args: ["make-host"], env: nativeEnv },
    { args: ["pythoninfo-host"], env: nativeEnv },
  ]
}

function stabilizeToolPaths(text: string, config: PythonToolchain, nodeExecutable: string): string {
  const logical = PYTHON_LIBRARIES.reduce(
    (path, library) => path.replaceAll(config.libraries[library], `<${library}>`),
    text,
  )
  return logical
    .replaceAll(config.processObject, LOGICAL_PLACEHOLDERS.processObject)
    .replaceAll(config.socketsObject, LOGICAL_PLACEHOLDERS.socketsObject)
    .replaceAll(config.locksObject, LOGICAL_PLACEHOLDERS.locksObject)
    .replaceAll(config.sysroot, LOGICAL_PLACEHOLDERS.sysroot)
    .replaceAll(pythonHost, LOGICAL_PLACEHOLDERS.pythonHost)
    .replaceAll(nodeExecutable, LOGICAL_PLACEHOLDERS.node)
}

/** Names the build machine's folders in the sysconfig files that ship with the standard library. */
function logicalSysconfig(source: string, config: PythonToolchain, nodeExecutable: string) {
  return (text: string): string =>
    stabilizeToolPaths(text, config, nodeExecutable)
      .replaceAll(source, LOGICAL_PLACEHOLDERS.source)
      .replaceAll(config.sdk, LOGICAL_PLACEHOLDERS.sdk)
}

const LOGICAL_FLAGS: readonly string[] = ["CFLAGS", "CPPFLAGS", "LDFLAGS"]

/**
 * Normalize absolute host/scratch paths in recorded recipe steps to logical tokens so
 * building or requalifying in a different scratch root produces stable receipts.
 */
export function logicalPythonRecipeSteps(
  steps: ReturnType<typeof pythonBuildRecipe>,
  config: PythonToolchain,
  nodeExecutable = resolveNodeRunner().executable,
) {
  const names = LOGICAL_FLAGS.concat(Object.keys(pythonLibraryConfigureEnv(config.libraries)))
  return steps.map((step) => ({
    args: step.args.map((arg) => stabilizeToolPaths(arg, config, nodeExecutable)),
    flags: Object.fromEntries(
      names.map((name) => {
        const value = step.env[name]
        return [name, value && stabilizeToolPaths(value, config, nodeExecutable)]
      }),
    ),
  }))
}

/**
 * Compute a path-independent toolchain identity from the pinned SDK VERSION, wasi-libc pin/build
 * recipe, linked object bytes, libc archive bytes, static library pins and recipes, and logical
 * build steps. Keeps the path-keyed local sysroot cache key private so moving identical SDK bytes
 * does not alter `python-build.json`.
 */
export function portableToolchainIdentity(
  config: PythonToolchain,
  recipeSteps: ReturnType<typeof logicalPythonRecipeSteps>,
  waffleRoot: string = waffleSourceRoot,
): string {
  const hash = createHash("sha256")
  hash.update("waffle-python-portable-toolchain/1\n")
  hash.update(readFileSync(resolve(config.sdk, "VERSION"), "utf8").trim())
  hash.update("\n")
  hash.update(readFileSync(resolve(waffleRoot, "scripts/wasi-libc.json")))
  hash.update(readFileSync(resolve(waffleRoot, "scripts/build-wasi-libc.sh")))
  hash.update(sha256(readFileSync(config.processObject)))
  hash.update("\n")
  hash.update(sha256(readFileSync(config.socketsObject)))
  hash.update("\n")
  hash.update(sha256(readFileSync(config.locksObject)))
  hash.update("\n")
  const libcArchive = resolve(config.sysroot, "lib/wasm32-wasip1/libc.a")
  hash.update(existsSync(libcArchive) ? sha256(readFileSync(libcArchive)) : "no-libc-archive")
  hash.update("\n")
  const pins = readStaticLibraryLock(repositoryRoot)
  hash.update(JSON.stringify(mapPythonLibraries((library) => pins[library])))
  hash.update("\n")
  const recipes = PYTHON_LIBRARIES.map(staticLibraryDirectory)
  hash.update(JSON.stringify(hashTrackedInputs(repositoryRoot, recipes, "static library")))
  hash.update("\n")
  hash.update(JSON.stringify(recipeSteps))
  return hash.digest("hex")
}

/**
 * The checks every interpreter passes, whether freshly linked or staged from an accepted producer.
 * The required imports reject an interpreter linked against the libc socket stubs.
 */
export function pythonGuestVerification(sdk?: string): WasiGuestVerification {
  const checks = { profile: "shared", requiredImports: PYTHON_REQUIRED_IMPORTS } as const
  return sdk === undefined ? checks : { sdk, ...checks }
}

/** Stage an accepted Python producer directory into a fresh raw-object output directory. */
export async function stagePythonArtifact(source: string, output: string, sdk?: string) {
  const { descriptor } = assertPythonProducerReceipt(
    source,
    readFileSync(resolve(source, "python-build.json")),
  )
  const wasmPath = resolve(source, "python.wasm")
  const verification = pythonGuestVerification(sdk)
  verifyWasiGuest(wasmPath, verification)
  verifyLinkedInventoryArtifacts([{ routeId: pythonStartupRouteId, wasmPath }], sdk ? { sdk } : {})
  assert.notEqual(resolve(source), resolve(output), "Stage source and output must differ")
  assert.ok(
    !existsSync(output) || !readdirSync(output).length,
    "Use a fresh Python staging directory",
  )
  mkdirSync(output, { recursive: true })
  for (const name of [archiveName, "python-build.json"]) {
    copyFileSync(resolve(source, name), resolve(output, name))
  }
  await withPinnedProgramPreparation((prepare) => {
    stageProgram(
      wasmPath,
      resolve(output, "python.wasm"),
      verification,
      resolve(source, "python-build.json"),
      {
        prepare: prepare("python"),
        emitReferences: false,
      },
    )
  })
  const cpythonNotices = readFileSync(resolve(source, "python.NOTICES.txt"), "utf8")
  writeFileSync(resolve(output, "THIRD_PARTY_NOTICES.txt"), combinedPythonNotices(cpythonNotices))
  return descriptor
}

interface PythonUsageCase {
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly input?: string
  readonly status: number
  readonly stdout: string
  readonly stderr?: string
  readonly runtimeStdoutPattern?: RegExp
  readonly runtimeArgs?: readonly string[]
  readonly runtimeStdout?: string
}

const pythonGuestFiles = {
  "/input.txt": "wrong root decoy\n",
  "/home/guest/input.txt": "payload input\n",
  "/home/guest/python-case.py":
    'import pathlib,sys\nprint(sys.argv)\ndata=pathlib.Path("/home/guest/input.txt").read_text()\nprint(data,end="")\npathlib.Path("/home/guest/result.txt").write_text(data.upper())\nprint("script-stderr",file=sys.stderr)\nsys.exit(7)\n',
  "/home/guest/資料 cwd/input file.txt": "utf8 payload\n",
  "/home/guest/資料 cwd/資料 dir/relative-case.py":
    'import os,pathlib\nprint(os.getcwd())\nprint(os.environ.get("PWD"))\nprint(pathlib.Path("input file.txt").read_text(),end="")\n',
  "/home/guest/unittest_suite/test_smoke.py":
    "import unittest\n\nclass SmokeTest(unittest.TestCase):\n    def test_math(self):\n        self.assertEqual(6 * 7, 42)\n",
}

/** A writer in a second process must wait while the first one holds the database file. */
const DATABASE_FILE_CASE = `
import os, sqlite3, sys
path = "/home/guest/case.db"
WRITE = "import sqlite3,sys\\ntry: sqlite3.connect(sys.argv[1], timeout=0).execute('BEGIN IMMEDIATE')\\nexcept sqlite3.OperationalError as error: print(error)"
db = sqlite3.connect(path)
db.execute("CREATE TABLE item(value)")
db.execute("INSERT INTO item VALUES (1)")
child = os.posix_spawn("/usr/bin/python", [sys.executable, "-c", WRITE, path], os.environ)
os.waitpid(child, 0)
db.commit()
db.execute("PRAGMA locking_mode=EXCLUSIVE")
print(db.execute("PRAGMA journal_mode=WAL").fetchone())
db.close()
print(sqlite3.connect(path).execute("SELECT value FROM item").fetchall())
os.unlink(path)
`

function pythonUsageCases(): readonly PythonUsageCase[] {
  const pins = readStaticLibraryLock(repositoryRoot)
  return [
    { args: ["--version"], status: 0, stdout: "Python 3.15.2\n" },
    {
      // The stock Preview 1 host has no system load data.
      args: loadAverageCase.args,
      status: loadAverageCase.status,
      stdout: "Load averages are unobtainable\n",
      runtimeStdout: loadAverageCase.stdout,
    },
    {
      args: [
        "-c",
        `import gzip,zlib; print(zlib.ZLIB_RUNTIME_VERSION); print(gzip.decompress(gzip.compress(b"waffle" * 99)) == b"waffle" * 99)`,
      ],
      status: 0,
      stdout: `${pins[STATIC_LIBRARY.ZLIB].version}\nTrue\n`,
    },
    {
      args: [
        "-c",
        `import bz2,sqlite3; print(bz2.decompress(bz2.compress(b"waffle" * 99)) == b"waffle" * 99); print(sqlite3.sqlite_version); print(sqlite3.connect(":memory:").execute("SELECT sqrt(9)").fetchone())`,
      ],
      status: 0,
      stdout: `True\n${pins[STATIC_LIBRARY.SQLITE].version}\n(3.0,)\n`,
    },
    {
      // The second writer needs an installed Python, which only the Waffle runtime has.
      args: [
        "-c",
        "import sqlite3; db = sqlite3.connect('/home/guest/data.db'); db.execute('CREATE TABLE item(value)'); print(db.execute('SELECT count(*) FROM item').fetchone())",
      ],
      status: 0,
      stdout: "(0,)\n",
      runtimeArgs: ["-c", DATABASE_FILE_CASE],
      runtimeStdout: "database is locked\n('delete',)\n[(1,)]\n",
    },
    {
      args: ["-c", "import os,time; time.sleep(0.001); print(os.getpid())"],
      status: 0,
      stdout: "42\n",
      runtimeStdoutPattern: /^[1-9]\d*\n$/,
    },
    {
      args: [
        "-c",
        'import json,os,sys,sysconfig; print(sys.version.split()[0]); print(json.dumps({"ok":True})); print(os.getcwd()); print(os.environ.get("PWD")); print(sysconfig.get_python_version()); print(sysconfig.get_config_var("HOST_GNU_TYPE")); print(sysconfig.get_config_var("MACHDEP")); print(sys.executable); print(sys.argv)',
        "alpha",
      ],
      status: 0,
      stdout: `3.15.2\n{"ok": true}\n/\nNone\n3.15\nwasm32-unknown-wasip1\nwasi\n${pythonSource.argv0}\n['-c', 'alpha']\n`,
    },
    {
      args: [
        "-c",
        'import sys; print(sys.stdin.read().upper(),end=""); print("python-stderr",file=sys.stderr); sys.exit(7)',
      ],
      input: "from stdin\n",
      status: 7,
      stdout: "FROM STDIN\n",
      stderr: "python-stderr\n",
    },
    {
      args: ["/home/guest/python-case.py", "alpha"],
      status: 7,
      stdout: "['/home/guest/python-case.py', 'alpha']\npayload input\n",
      stderr: "script-stderr\n",
    },
    {
      // Standalone command runner uses stockRuntimeNet (ENOSYS); real Waffle runtime has AF_INET6.
      args: [
        "-c",
        "import errno,select,socket\ntry: socket.socket(socket.AF_INET6)\nexcept OSError as e: print(errno.errorcode[e.errno], socket.has_ipv6)",
      ],
      status: 0,
      stdout: "ENOSYS True\n",
      runtimeArgs: [
        "-c",
        "import socket\nwith socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as s: s.bind(('::1', 0)); print(s.getsockname()[0], socket.has_ipv6)",
      ],
      runtimeStdout: "::1 True\n",
    },
    {
      cwd: "/home/guest",
      args: [
        "-c",
        'import os,pathlib; print(os.getcwd()); print(os.environ.get("PWD")); print(pathlib.Path("input.txt").read_text(),end="")',
      ],
      status: 0,
      stdout: "/home/guest\nNone\npayload input\n",
    },
    {
      cwd: "/home/guest/資料 cwd",
      env: { PWD: "/stale-directory" },
      args: ["資料 dir/relative-case.py"],
      status: 0,
      stdout: "/home/guest/資料 cwd\n/stale-directory\nutf8 payload\n",
    },
    {
      cwd: "/home/guest/unittest_suite",
      args: [
        "-c",
        "import io, unittest; suite = unittest.TestLoader().discover('.', pattern='test_*.py'); result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite); print(result.testsRun, result.wasSuccessful())",
      ],
      status: 0,
      stdout: "1 True\n",
    },
    {
      args: selectedStdlibProbeCase.args,
      status: selectedStdlibProbeCase.status,
      stdout: selectedStdlibProbeCase.stdout,
    },
  ]
}

function runtimeWorkerUrls(): {
  readonly fs: URL
  readonly preview1: URL
  readonly notification: URL
  readonly processOwner: URL
} {
  return {
    fs: new URL(import.meta.resolve("@waffle-os/runtime/workers/fs")),
    preview1: new URL(import.meta.resolve("@waffle-os/runtime/workers/preview1")),
    notification: new URL(import.meta.resolve("@waffle-os/runtime/workers/notification")),
    processOwner: new URL(import.meta.resolve("@waffle-os/runtime/workers/process-owner")),
  }
}

function assertRawPythonModule(wasmBytes: Buffer) {
  const module = new WebAssembly.Module(new Uint8Array(wasmBytes))
  const imports = WebAssembly.Module.imports(module)
  for (const entry of imports) {
    assert.equal(entry.kind, "function", `Non-function import: ${entry.module}.${entry.name}`)
    assert.ok(
      ALLOWED_IMPORT_MODULES.has(entry.module),
      `Unexpected import namespace: ${entry.module}.${entry.name}`,
    )
  }
  const exports = WebAssembly.Module.exports(module)
  const nameSectionBytes = WebAssembly.Module.customSections(module, "name").map(
    (section) => section.byteLength,
  )
  return { imports, exports, nameSectionBytes }
}

/**
 * Audit the raw CPython artifact against the real installed `@waffle-os/runtime` using public
 * exports and Node/Bun workers, verifying imports, stdlib hydration, streams, cwd, sockets,
 * VFS writes, and complete worker teardown.
 */
export async function auditWaffle(
  output: string,
  runtimeIdentity: InstalledRuntimeIdentity = auditWaffleSource(repositoryRoot),
) {
  const rawBytes = readFileSync(resolve(output, "python.wasm"))
  const moduleInfo = assertRawPythonModule(rawBytes)
  const { descriptor } = validatePythonPayload(output)
  const archiveBytes = new Uint8Array(readFileSync(resolve(output, archiveName)))

  const prepared = await withPinnedProgramPreparation((prepare) =>
    prepare("python").prepare(stripWasmNames(rawBytes)),
  )

  const usingNodeWorkers = typeof Bun === "undefined"
  if (usingNodeWorkers) installNodeWorkers()
  const workers = runtimeWorkerUrls()
  const runtime = createRuntime({
    workers,
    filesystem: { storage: "memory" },
  })
  const payload = createPythonPayload(runtime, descriptor, { archive: archiveBytes })
  let installation: Awaited<ReturnType<typeof installPrograms>> | undefined
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  try {
    for (const [path, text] of Object.entries(pythonGuestFiles)) {
      const parent = path.slice(0, path.lastIndexOf("/"))
      if (parent) await runtime.filesystem.mkdirp(parent)
      await runtime.filesystem.writeFile(path, text)
    }
    const pkg = defineProgramPackage({
      name: "python",
      programs: [
        {
          path: "/usr/bin/python",
          aliases: ["/usr/bin/python3", "/bin/python3"],
          argv0: pythonSource.argv0,
          prepared: prepared.operation.receipt,
          source: () => payload.load(async () => new Uint8Array(prepared.bytes)),
        },
      ],
    })
    installation = await installPrograms(runtime, [pkg])
    const qualification = []
    for (const fixture of pythonUsageCases()) {
      const cwd = fixture.cwd ?? "/"
      const env = { PYTHONDONTWRITEBYTECODE: "1", ...fixture.env }
      const args = fixture.runtimeArgs ?? fixture.args
      const run = await runtime.run("/usr/bin/python", Array.from(args), {
        cwd,
        env,
        ...(fixture.input !== undefined ? { stdin: encoder.encode(fixture.input) } : {}),
        deadlineMs: 60_000,
      })
      const status = run.exit?.kind === "exited" ? run.exit.code : -1
      const stdout = decoder.decode(run.stdout.bytes)
      const stderr = decoder.decode(run.stderr.bytes)
      assert.equal(status, fixture.status, stderr)
      if (fixture.runtimeStdoutPattern) {
        assert.match(stdout, fixture.runtimeStdoutPattern)
      } else {
        assert.equal(stdout, fixture.runtimeStdout ?? fixture.stdout)
      }
      assert.equal(stderr, fixture.stderr ?? "")
      qualification.push({ argv: args, cwd, env, status, stdout, stderr })
    }
    const written = await runtime.filesystem.readFile("/home/guest/result.txt")
    assert.equal(decoder.decode(written), "PAYLOAD INPUT\n")
    return {
      imports: moduleInfo.imports,
      exports: moduleInfo.exports,
      nameSectionBytes: moduleInfo.nameSectionBytes,
      preopens: { "/": "/" },
      waffle: runtimeIdentity,
      qualification,
    }
  } finally {
    await installation?.dispose()
    await payload.dispose()
    await runtime.dispose()
    if (usingNodeWorkers) {
      await stopNodeWorkers()
      assert.equal(liveNodeWorkers(), 0)
    }
  }
}

function qualifyPythonCommand(output: string, nodeRunner: NodeRunnerInfo = resolveNodeRunner()) {
  const scratchParent = resolve(root, ".build")
  mkdirSync(scratchParent, { recursive: true })
  const scratch = mkdtempSync(resolve(scratchParent, "python-qualification-"))
  try {
    materializePythonPayload(output, scratch)
    for (const [path, text] of Object.entries(pythonGuestFiles)) {
      const destination = resolve(scratch, `.${path}`)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, text)
    }
    const results = pythonUsageCases().map((fixture) => {
      const cwd = fixture.cwd ?? "/"
      const env = { PYTHONDONTWRITEBYTECODE: "1", ...fixture.env }
      const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`])
      const args = [
        "--disable-warning=ExperimentalWarning",
        commandHarness,
        "--cwd",
        cwd,
        "--argv0",
        pythonSource.argv0,
        "--dir",
        `/=${scratch}`,
      ].concat(envArgs, ["--", resolve(output, "python.wasm")], fixture.args)
      const result = spawnSync(nodeRunner.executable, args, {
        input: fixture.input,
        timeout: 60_000,
        encoding: "utf8",
      })
      if (result.error) throw result.error
      assert.equal(result.status, fixture.status, result.stderr)
      assert.equal(result.stdout, fixture.stdout)
      assert.equal(result.stderr, fixture.stderr ?? "")
      return {
        argv: fixture.args,
        cwd,
        env,
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    })
    assert.equal(readFileSync(resolve(scratch, "home/guest/result.txt"), "utf8"), "PAYLOAD INPUT\n")
    return results
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function qualifyNativePython(source: string, work: string) {
  const builds = readdirSync(resolve(source, "cross-build")).filter(
    (name) => name !== "wasm32-wasip1",
  )
  assert.equal(builds.length, 1, "Expected one upstream build interpreter")
  const build = builds[0]
  assert.ok(build !== undefined, "Expected one upstream build interpreter")
  const python = resolve(source, "cross-build", build, "python")
  const args = [
    "-c",
    'import json,sys,sysconfig; print(sys.version.split()[0]); print(json.dumps({"ok":True})); print(sysconfig.get_python_version()); print(sys.stdin.read().upper(),end=""); print("oracle-stderr",file=sys.stderr); sys.exit(7)',
  ]
  const result = spawnSync(python, args, { input: "payload input\n", encoding: "utf8" })
  if (result.error) throw result.error
  assert.equal(result.status, 7, result.stderr)
  assert.equal(result.stdout, '3.15.2\n{"ok": true}\n3.15\nPAYLOAD INPUT\n')
  assert.equal(result.stderr, "oracle-stderr\n")
  const evidence = {
    executableSha256: sha256(readFileSync(python)),
    argv: args,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  }
  writeFileSync(resolve(work, "native-oracle.json"), `${JSON.stringify(evidence, null, 2)}\n`)
  return evidence
}

export async function withPythonWorkspace<T>(
  parent: string,
  run: (work: string) => Promise<T>,
): Promise<T> {
  mkdirSync(parent, { recursive: true })
  const work = mkdtempSync(resolve(parent, "run-"))
  try {
    return await run(work)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export type PythonExecute = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown

export interface PythonCompileOptions {
  readonly recipe?: WasiBuildRecipe
  readonly prepare?: (
    work: string,
  ) => Promise<{ readonly source: string; readonly initialLib: string }>
  /** Builds the static libraries and returns their install prefixes. */
  readonly libraries?: () => Promise<PythonLibraryPrefixes>
  readonly execute?: PythonExecute
  readonly verifier?: typeof verifyWasiGuest
  readonly verifyInventory?: typeof verifyLinkedInventoryArtifacts
}

export async function compilePythonWasi(work: string, options: PythonCompileOptions = {}) {
  const recipe = options.recipe ?? familyRecipe
  const execute = options.execute ?? execFileSync
  const verifier = options.verifier ?? verifyWasiGuest
  const verifyInventory = options.verifyInventory ?? verifyLinkedInventoryArtifacts
  const tmpDir = resolve(work, "tmp")
  mkdirSync(tmpDir, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    ...(recipe.env ?? process.env),
    WASI_LIBC_SCRATCH_ROOT: work,
    TMPDIR: tmpDir,
    GIT_CEILING_DIRECTORIES: work,
  }
  execute(
    "python3",
    [
      "-X",
      "cpu_count=2",
      "-c",
      'import os; assert os.cpu_count() == 2, "Python 3.13+ with -X cpu_count support is required"',
    ],
    { env, stdio: "inherit" },
  )
  const { source, initialLib } = options.prepare
    ? await options.prepare(work)
    : await preparePythonSource(root, work)
  installConfigSite(work)
  const [command, args] = wasiSysrootCommand(recipe)
  execute(command, args, { cwd: recipe.root, env, stdio: "inherit" })
  const ensureLibraries = options.libraries ?? (() => ensurePythonLibraries(wasiTarget, env))
  const config = pythonToolchain({ ...recipe, env }, await ensureLibraries())
  assert.ok(hasSysrootOutputs(config.sysroot), `Incomplete Waffle sysroot: ${config.sysroot}`)
  const steps = pythonBuildRecipe(config, env)
  for (const step of steps) {
    execute("python3", ["-X", "cpu_count=2", "Platforms/WASI"].concat(step.args), {
      cwd: source,
      env: step.env,
      stdio: "inherit",
    })
  }
  const host = resolve(source, buildPrefix)
  const guest = resolve(host, "python.wasm")
  verifier(guest, pythonGuestVerification(config.sdk))
  verifyInventory([{ routeId: pythonStartupRouteId, wasmPath: guest }], {
    sdk: config.sdk,
  })
  return { source, initialLib, host, guest, config }
}

async function runPythonProducer(producerDir: string, work: string) {
  auditWaffleSource(repositoryRoot)
  assert.ok(
    !existsSync(producerDir) || !readdirSync(producerDir).length,
    "Use a fresh output directory or --stage an artifact",
  )
  const { source, initialLib, host, guest, config } = await compilePythonWasi(work)
  mkdirSync(producerDir, { recursive: true })
  copyFileSync(guest, resolve(producerDir, "python.wasm"))
  mkdirSync(rawPythonReleaseDir, { recursive: true })
  copyFileSync(guest, resolve(rawPythonReleaseDir, "python.wasm"))
  stagePythonPayload(initialLib, host, producerDir, {
    logicalPaths: logicalSysconfig(source, config, resolveNodeRunner().executable),
  })
  pythonNotices(source, producerDir)
  const nativeOracle = qualifyNativePython(source, work)
  const receipt = await qualifyPythonArtifact(producerDir, nativeOracle)
  const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`)
  writeFileSync(resolve(producerDir, "python-build.json"), bytes)
  assertPythonProducerReceipt(producerDir, bytes)
}

export interface PythonProducerReceiptInputs {
  readonly config: PythonToolchain
  readonly nodeRunner: NodeRunnerInfo
  readonly buildDriverPython: string
  readonly runtimeIdentity: InstalledRuntimeIdentity
  readonly releaseDescriptor: ReturnType<typeof toReleaseStdlibDescriptor>
  readonly descriptor: ReturnType<typeof validatePythonPayload>["descriptor"]
  readonly assets: Readonly<Record<string, string>>
  readonly interpreterBytes: number
  readonly interpreterGzipBytes: number
  readonly audit: Awaited<ReturnType<typeof auditWaffle>>
  readonly qualification: ReturnType<typeof qualifyPythonCommand>
  readonly nativeOracle: unknown
  readonly waffleRoot?: string
}

export function buildPythonProducerReceiptObject(inputs: PythonProducerReceiptInputs) {
  const recipe = logicalPythonRecipeSteps(
    pythonBuildRecipe(inputs.config, process.env, inputs.nodeRunner.executable),
    inputs.config,
    inputs.nodeRunner.executable,
  )
  const sysrootRecipe = portableToolchainIdentity(inputs.config, recipe, inputs.waffleRoot)
  return {
    schema: PYTHON_PRODUCER_SCHEMA,
    revision: pythonSource.revision,
    argv0: pythonSource.argv0,
    stdlib: inputs.releaseDescriptor,
    cpython: pythonSource.revision,
    source: pythonSource,
    appliedPatches: sourcePatches(PATCH_LIST.INTERPRETER),
    startupRouteId: pythonStartupRouteId,
    profile: "shared",
    waffle: inputs.audit.waffle,
    sdk: readFileSync(resolve(inputs.config.sdk, "VERSION"), "utf8"),
    sysrootRecipe,
    recipe,
    assets: inputs.assets,
    interpreterBytes: inputs.interpreterBytes,
    archiveBytes: inputs.descriptor.compressedBytes,
    tarBytes: inputs.descriptor.tarBytes,
    payloadFiles: inputs.descriptor.payloadFiles,
    payloadBytes: inputs.descriptor.payloadBytes,
    audit: inputs.audit,
    qualification: inputs.qualification,
    memoryMaximumBytes: 268435456,
    nativeOracle: inputs.nativeOracle,
    qualificationTools: {
      node: inputs.nodeRunner.version,
      pythonHostSha256: sha256(readFileSync(pythonHost)),
      commandHarness: LOGICAL_PLACEHOLDERS.wasiCommand,
      commandRunnerSha256: inputs.runtimeIdentity.commandRunnerSha256,
      buildDriverPython: inputs.buildDriverPython,
    },
    transfer: {
      interpreterGzipBytes: inputs.interpreterGzipBytes,
    },
  }
}

async function qualifyPythonArtifact(output: string, nativeOracle: unknown = null) {
  const runtimeIdentity = auditWaffleSource(repositoryRoot)
  const nodeRunner = resolveNodeRunner()
  const config = pythonToolchain(familyRecipe, pythonLibraryPrefixes(wasiTarget))
  const wasmPath = resolve(output, "python.wasm")
  verifyWasiGuest(wasmPath, pythonGuestVerification(config.sdk))
  verifyLinkedInventoryArtifacts([{ routeId: pythonStartupRouteId, wasmPath }], {
    sdk: config.sdk,
  })
  const { descriptor } = validatePythonPayload(output)
  const releaseDescriptor = toReleaseStdlibDescriptor(descriptor)
  const audit = await auditWaffle(output, runtimeIdentity)
  const qualification = qualifyPythonCommand(output, nodeRunner)
  const assets = Object.fromEntries(
    producerAssets.map((name) => [name, sha256(readFileSync(resolve(output, name)))]),
  )
  const wasmBytes = readFileSync(wasmPath)
  const receipt = buildPythonProducerReceiptObject({
    config,
    nodeRunner,
    buildDriverPython: execFileSync("python3", ["--version"], { encoding: "utf8" }).trim(),
    runtimeIdentity,
    releaseDescriptor,
    descriptor,
    assets,
    interpreterBytes: wasmBytes.length,
    interpreterGzipBytes: gzipSync(wasmBytes).length,
    audit,
    qualification,
    nativeOracle,
  })
  assert.equal(assets[archiveName], descriptor.sha256)
  console.log(`Qualified CPython artifact: ${output}`)
  return receipt
}

export async function qualifyExistingPythonArtifact(options: {
  readonly artifact: string
  readonly evidence: string
  readonly nativeOracle?: unknown
}) {
  const original = readFileSync(resolve(options.artifact, "python-build.json"))
  const { receipt: producer } = assertPythonProducerReceipt(options.artifact, original)
  const qualification = await qualifyPythonArtifact(
    options.artifact,
    options.nativeOracle ?? producer.nativeOracle,
  )
  const evidence = {
    producerReceiptSha256: sha256(original),
    producer,
    runtime: qualification.waffle,
    assets: qualification.assets,
    audit: qualification.audit,
    qualification: qualification.qualification,
    qualificationTools: qualification.qualificationTools,
    transfer: qualification.transfer,
  }
  writeFileSync(options.evidence, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx" })
  assert.deepEqual(readFileSync(resolve(options.artifact, "python-build.json")), original)
}

async function buildAndStageDefault(distDir: string, work: string) {
  rmSync(defaultProducerDir, { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
  await withPythonWorkspace(work, (scratch) => runPythonProducer(defaultProducerDir, scratch))
  await stagePythonArtifact(defaultProducerDir, distDir)
}

async function cli() {
  const args = process.argv.slice(2)
  let output: string | undefined
  let stage: string | undefined
  let qualify: string | undefined
  let work = familyTargetRoot
  let prepareOnly = false
  let noticesOnly = false
  while (args.length) {
    const option = args.shift()
    if (option === "--prepare-only") {
      prepareOnly = true
      continue
    }
    if (option === "--notices-only") {
      noticesOnly = true
      continue
    }
    const value = args.shift()
    assert.ok(value, `Missing value for ${option}`)
    if (option === "--output") output = resolve(value)
    else if (option === "--stage") stage = resolve(value)
    else if (option === "--qualify") qualify = resolve(value)
    else if (option === "--work") work = resolve(value)
    else throw new Error(`Unknown option: ${option}`)
  }
  if (prepareOnly) {
    const source = await verifiedPythonSource(root)
    console.log(JSON.stringify({ prepared: source }))
    return
  }
  if (noticesOnly) {
    const source = await verifiedPythonSource(root)
    const distDir = output ?? resolve(root, "dist")
    writeCombinedPythonNotices(source, distDir)
    console.log(JSON.stringify({ notices: resolve(distDir, "THIRD_PARTY_NOTICES.txt") }))
    return
  }
  assert.ok(!(stage && qualify), "Choose either --stage or --qualify")
  if (stage) {
    await stagePythonArtifact(stage, output ?? resolve(root, "dist"))
    return
  }
  if (qualify) {
    assert.ok(output, "--qualify requires --output for the evidence path")
    await qualifyExistingPythonArtifact({ artifact: qualify, evidence: output })
    return
  }
  if (output) {
    await withPythonWorkspace(work, (scratch) => runPythonProducer(output, scratch))
    return
  }
  await buildAndStageDefault(resolve(root, "dist"), work)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await cli()
}
