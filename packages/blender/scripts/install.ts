import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, join, resolve } from "node:path"
import { stageProgram, WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { assertNoBuildPaths } from "../../../tools/offline/build-paths.ts"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import { readPinnedArchive } from "../../../tools/pinned-source.ts"
import {
  BLENDER_RESOURCES_FILENAME,
  BLENDER_SITE_PACKAGES_DIR,
  createBlenderResourcesTarGz,
} from "../../../tools/payloads/blender.ts"
import { BLENDER_PROGRAM_ID, FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { ensureLibpython, PYTHON_ABI } from "../../python/scripts/libpython.ts"
import { ensurePreparedPythonSource, pythonNotices } from "../../python/scripts/python-source.ts"
import { runTool } from "../../static-libs/scripts/cmake-toolchain.ts"
import type { ConfiguredBlender } from "./configure.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { blenderLibraryNotices, wheelNotices } from "./licenses.ts"
import { trackedLicensePath } from "./source.ts"
import { packageRoot, readBlenderLock, repoRoot, workRoot } from "./lock.ts"
import { BLENDER_INSTALL_PREFIX, BLENDER_PROGRAM } from "./options.ts"
import type { RegisteredTest } from "./registered-tests.ts"

/** Versioned as upstream names it: the release series, without the patch level. */
const BLENDER_RESOURCES = `share/blender/${readBlenderLock().version.split(".").slice(0, 2).join(".")}`
const PYTHON_LIBRARY = `lib/python${PYTHON_ABI}`
/** CPython's own test suite, which the stock Python package ships and nothing here imports. */
const UNUSED_STDLIB: ReadonlySet<string> = new Set(["test", "__pycache__"])

const INSTALL_ROOT = resolve(workRoot, "install")
export const BLENDER_DIST_DIR = resolve(packageRoot, "dist")

/** An installed Blender, ready to run: the prepared program and the files it reads. */
export const BLENDER_INSTALL = {
  root: INSTALL_ROOT,
  program: "blender.wasm",
  receipt: "blender.receipt.json",
  resources: BLENDER_RESOURCES_FILENAME,
  /** Upstream's test list, as `RegisteredTest[]`. */
  tests: "tests.json",
  notices: "THIRD_PARTY_NOTICES.txt",
  /** Where Blender looks for its data and for Python's library, when not under its own prefix. */
  environment: {
    BLENDER_SYSTEM_RESOURCES: join(INSTALL_ROOT, BLENDER_INSTALL_PREFIX, BLENDER_RESOURCES),
    BLENDER_SYSTEM_PYTHON: join(INSTALL_ROOT, BLENDER_INSTALL_PREFIX),
  },
} as const

export async function installPythonPackages(
  sitePackages: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const scratch = mkdtempSync(resolve(workRoot, ".wheel-"))
  try {
    for (const { name, archive } of readBlenderLock().pythonPackages) {
      const wheel = join(scratch, `${name}.whl`)
      writeFileSync(wheel, await readPinnedArchive(archive, env))
      execFileSync("python3", ["-I", "-m", "zipfile", "-e", wheel, sitePackages])
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Python's standard library and build configuration for local host-mounted runs. */
export async function installPythonLibrary(library: string, env: NodeJS.ProcessEnv): Promise<void> {
  const source = await ensurePreparedPythonSource(resolve(repoRoot, "packages/python"))
  cpSync(join(source, "Lib"), library, {
    recursive: true,
    filter: (path) => !UNUSED_STDLIB.has(basename(path)),
  })
  const built = join((await ensureLibpython(env)).prefix, PYTHON_LIBRARY)
  for (const name of readdirSync(built)) cpSync(join(built, name), join(library, name))
}

export function installedResourcesDir(stage: string): string {
  return join(stage, BLENDER_INSTALL_PREFIX, BLENDER_RESOURCES)
}

export function installedSitePackages(stage: string): string {
  return join(installedResourcesDir(stage), BLENDER_SITE_PACKAGES_DIR)
}

export function stageBlenderResourcesPayload(stage: string, outputPath: string) {
  const { archive, described } = createBlenderResourcesTarGz(installedResourcesDir(stage), {
    repoRoot,
  })
  writeFileSync(outputPath, archive)
  return described
}

export function writeInstalledNotices(stage: string, blocks: readonly string[]): void {
  const wheels = wheelNotices(installedSitePackages(stage))
  writeFileSync(join(stage, BLENDER_INSTALL.notices), blocks.concat(wheels).join("\n\n"))
}

export async function writeNotices(stage: string, prefixes: readonly string[]): Promise<void> {
  const scratch = mkdtempSync(join(stage, ".notices-"))
  pythonNotices(await ensurePreparedPythonSource(resolve(repoRoot, "packages/python")), scratch)
  const blender = readBlenderLock().licenses.map((pin) =>
    readFileSync(trackedLicensePath(pin), "utf8"),
  )
  const python = readFileSync(join(scratch, "python.NOTICES.txt"), "utf8")
  const blocks = blender.concat(python, blenderLibraryNotices(prefixes), wasiLibcNotices())
  writeInstalledNotices(stage, blocks)
  rmSync(scratch, { recursive: true })
}

/**
 * Stage `packages/blender/dist/` for `waffle-program-release/6` admission, emitting the
 * prepared binary, derivation receipt, `.gz`/`.br` companions, `blender-resources.tgz`, and
 * `THIRD_PARTY_NOTICES.txt` matching `packages/blender/package-artifacts.json`.
 */
export async function stageBlenderDist(
  installRoot: string = BLENDER_INSTALL.root,
  distDir: string = BLENDER_DIST_DIR,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const rawWasm = join(installRoot, `${BLENDER_PROGRAM}.wasm`)
  const route = findLinkedRoute(FAMILY.BLENDER, BLENDER_PROGRAM_ID, WASI_THREADS_TARGET)
  assert.ok(route, "Missing threaded blender linked route")
  const sdk = env.WASI_SDK_PATH
  verifyLinkedInventoryArtifacts(
    [{ routeId: route.id, commandName: BLENDER_PROGRAM_ID, wasmPath: rawWasm }],
    { sdk },
  )
  const verification = { ...guestVerification(route), sdk }
  mkdirSync(distDir, { recursive: true })
  await withPinnedProgramPreparation((prepare) =>
    stageProgram(rawWasm, join(distDir, BLENDER_INSTALL.program), verification, undefined, {
      prepare: prepare(BLENDER_PROGRAM_ID),
      emitReferences: false,
    }),
  )
  copyFileSync(
    join(installRoot, BLENDER_INSTALL.resources),
    join(distDir, BLENDER_INSTALL.resources),
  )
  copyFileSync(join(installRoot, BLENDER_INSTALL.notices), join(distDir, BLENDER_INSTALL.notices))
}

/** The linked program, refused when it names a file of the build machine. */
export function readLinkedProgram(path: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  const linked = readFileSync(path)
  assertNoBuildPaths(BLENDER_INSTALL.program, linked, env)
  return linked
}

/** Install the built program with its data, prepare it for the runtime, and list its tests. */
export async function installBlender(
  { dirs, host, env: buildEnv, noticePrefixes }: ConfiguredBlender,
  tests: readonly RegisteredTest[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const stage = mkdtempSync(resolve(workRoot, ".install-"))
  try {
    const installEnv = Object.assign({}, buildEnv, { DESTDIR: stage })
    runTool(host.tools.cmake, ["--install", dirs.build], dirs.build, installEnv)
    const library = join(stage, BLENDER_INSTALL_PREFIX, PYTHON_LIBRARY)
    mkdirSync(library, { recursive: true })
    await installPythonLibrary(library, env)
    const sitePackages = installedSitePackages(stage)
    mkdirSync(sitePackages, { recursive: true })
    await installPythonPackages(sitePackages, env)
    await writeNotices(stage, noticePrefixes)
    stageBlenderResourcesPayload(stage, join(stage, BLENDER_INSTALL.resources))
    const linked = readLinkedProgram(join(stage, `${BLENDER_PROGRAM}.wasm`), env)
    const prepared = await withPinnedProgramPreparation((prepare) =>
      prepare(BLENDER_PROGRAM_ID).prepare(new Uint8Array(linked)),
    )
    writeFileSync(join(stage, BLENDER_INSTALL.program), prepared.bytes)
    writeFileSync(
      join(stage, BLENDER_INSTALL.receipt),
      JSON.stringify(prepared.operation.receipt, null, 2),
    )
    writeFileSync(join(stage, BLENDER_INSTALL.tests), JSON.stringify(tests, null, 2))
    rmSync(BLENDER_INSTALL.root, { recursive: true, force: true })
    renameSync(stage, BLENDER_INSTALL.root)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
