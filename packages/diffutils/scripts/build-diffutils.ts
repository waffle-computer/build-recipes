import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  stageProgram,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiBuildEnvironment,
  wasiTarget,
  type ProgramPreparation,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/build-paths.ts"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import {
  findLinkedRoute,
  guestVerification,
  LINKED_ARTIFACTS,
} from "../../../tools/linked-artifacts.ts"
import { DIFFUTILS_PROGRAM_IDS, FAMILY } from "../../../tools/release-schema.ts"
import { readOrDownloadPinnedArchive } from "../../../tools/offline/archive-download.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import {
  buildRoot,
  configureOptions,
  familyRecipe,
  packageRoot,
  source,
  sourceLock,
  upstreamArchive,
  workspaceRoot,
} from "./build-config.ts"
import { generateDiffutilsNotices } from "./notices.ts"

export { packageRoot, source, workspaceRoot } from "./build-config.ts"
// sdiff keeps its 64 KiB editor buffer in the main stack frame. Leave the
// usual 64 KiB for its other locals and the functions it calls.
const SDIFF_STACK_BYTES = 128 * 1024
const RAW_FOLDER = "raw"
const receipt = resolve(source, ".waffle-source")
const sourceIdentity = sourceLock.upstream.archiveSha256

export type Execute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown

export interface DiffutilsBuildOptions {
  readonly recipe?: WasiBuildRecipe
  readonly buildDir?: string
  readonly execute?: Execute
  readonly verifier?: typeof verifyWasiGuest
  readonly prepare?: () => Promise<void>
}

function verifyNotices(root: string): void {
  verifyCompiledNotices(familyUpstream(FAMILY.DIFFUTILS), {
    pin: sourceLock.upstream.archiveSha256,
    root,
  })
}

export async function prepareDiffutilsSource() {
  if (existsSync(receipt)) {
    assert.equal(readFileSync(receipt, "utf8"), sourceIdentity)
    verifyNotices(source)
    return
  }
  assert.ok(!existsSync(source), `Unverified GNU diffutils source directory: ${source}`)
  const bytes = await readOrDownloadPinnedArchive(upstreamArchive)
  const build = resolve(packageRoot, ".build")
  mkdirSync(build, { recursive: true })
  const archive = resolve(build, "diffutils.tar.xz")
  const scratch = mkdtempSync(resolve(build, "source-"))
  writeFileSync(archive, bytes)
  try {
    execFileSync("tar", ["-xJf", archive, "--strip-components=1", "-C", scratch])
    verifyNotices(scratch)
    mkdirSync(dirname(source), { recursive: true })
    renameSync(scratch, source)
    writeFileSync(receipt, sourceIdentity)
  } finally {
    rmSync(archive, { force: true })
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Make does not rebuild an object when only the compile recipe changes, so a new recipe starts empty. */
function openBuildDirectory(directory: string, recipe: Readonly<Record<string, string>>): void {
  const stamp = resolve(directory, ".waffle-recipe")
  const identity = createHash("sha256").update(JSON.stringify(recipe)).digest("hex")
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === identity) return
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(directory, { recursive: true })
  writeFileSync(stamp, identity)
}

/** Where `make` builds a route, and how its programs are linked. */
function routeBuilds(recipe: WasiBuildRecipe, root: string) {
  return LINKED_ARTIFACTS.filter(({ packageName }) => packageName === FAMILY.DIFFUTILS).map(
    (route) => {
      const profile = { profile: true, forkProfile: route.forkProfile }
      return {
        route,
        directory: resolve(root, route.id),
        config: wasiBuildConfiguration(recipe, profile),
        inherited: wasiBuildEnvironment(recipe, ".build/diffutils", profile),
      }
    },
  )
}

type RouteBuild = ReturnType<typeof routeBuilds>[number]

/** Configure finds `fork` only where the route links it, so each route has a build of its own. */
function buildRoute({ route, directory, config, inherited }: RouteBuild, execute: Execute) {
  const targetFlags = `--target=${wasiTarget} --sysroot=${config.sysroot}`
  const ldFlags = [targetFlags, "-Wl,--max-memory=268435456"]
    .concat(config.cLinkFlags, [
      "-lwasi-emulated-mman",
      "-lwasi-emulated-signal",
      "-lwasi-emulated-process-clocks",
    ])
    .join(" ")
  const flags = {
    CC: config.linker,
    CFLAGS: [
      targetFlags,
      "-Oz",
      "-D_WASI_EMULATED_MMAN",
      "-D_WASI_EMULATED_SIGNAL",
      "-D_WASI_EMULATED_PROCESS_CLOCKS",
      CHECKOUT_PATH_MAP,
    ]
      .concat(config.cFlags)
      .join(" "),
    LDFLAGS: ldFlags,
  }
  const env = { ...inherited, ...flags }
  // GNU configure tries to execute this test even when cross-compiling.
  const args = ["--host=wasm32-wasip1", "gl_cv_func_strcasecmp_works=yes"].concat(configureOptions)
  openBuildDirectory(directory, {
    ...flags,
    source: sourceIdentity,
    configure: args.join(" "),
  })
  execute(resolve(source, "configure"), args, { cwd: directory, env, stdio: "inherit" })
  const makeOptions = { cwd: workspaceRoot, env, stdio: "inherit" } as const
  execute("make", ["-C", resolve(directory, "lib"), "-j2"], makeOptions)
  // Automake does not relink existing executables when only LDFLAGS changes.
  for (const name of route.commands) rmSync(resolve(directory, "src", name), { force: true })
  const targets = [
    "-C",
    resolve(directory, "src"),
    "-j2",
    `--eval=sdiff: private LDFLAGS += -Wl,-z,stack-size=${SDIFF_STACK_BYTES}`,
    "paths.h",
    "version.h",
  ].concat(route.commands)
  execute("make", targets, makeOptions)
}

/** Builds every program into `raw` in the folder. */
export async function buildDiffutils(options: DiffutilsBuildOptions = {}) {
  const root = options.buildDir ?? buildRoot
  const raw = resolve(root, RAW_FOLDER)
  const prepare = options.prepare ?? prepareDiffutilsSource
  const execute = options.execute ?? execFileSync
  const verifier = options.verifier ?? verifyWasiGuest
  await prepare()
  mkdirSync(raw, { recursive: true })
  for (const build of routeBuilds(options.recipe ?? familyRecipe, root)) {
    const { route, directory, config } = build
    buildRoute(build, execute)
    const programs = route.commands.map((name) => resolve(directory, "src", name))
    execute("cp", programs.concat(raw), { cwd: root, env: process.env, stdio: "inherit" })
    for (const name of route.commands) {
      verifier(resolve(raw, name), { sdk: config.sdk, ...guestVerification(route) })
    }
  }
}

interface ProgramSize {
  readonly rawBytes: number
  readonly strippedBytes: number
  readonly brotliBytes: number
  readonly strippedSha256: string
}

function stageGuest(
  program: (typeof DIFFUTILS_PROGRAM_IDS)[number],
  sdk: string,
  prepare: ProgramPreparation,
): ProgramSize {
  const route = findLinkedRoute(FAMILY.DIFFUTILS, program)
  assert.ok(route, `No route links ${program}`)
  const guest = resolve(buildRoot, RAW_FOLDER, program)
  const destination = resolve(packageRoot, `dist/${program}.wasm`)
  const verification = { sdk, ...guestVerification(route) }
  const derivation = stageProgram(guest, destination, verification, undefined, {
    prepare,
    emitReferences: false,
  })
  return {
    rawBytes: derivation.input.bytes,
    strippedBytes: derivation.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    strippedSha256: derivation.output.sha256,
  }
}

export async function stageDiffutils() {
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true })
  const config = wasiBuildConfiguration(familyRecipe, { profile: true })
  const programs = await withPinnedProgramPreparation((prepare) =>
    Object.fromEntries(
      DIFFUTILS_PROGRAM_IDS.map((name) => [name, stageGuest(name, config.sdk, prepare(name))]),
    ),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: sourceLock.upstream.version,
    archiveSha256: sourceLock.upstream.archiveSha256,
    programs,
  }
  writeFileSync(
    resolve(packageRoot, "dist/diffutils.sizes.json"),
    `${JSON.stringify(sizes, null, 2)}\n`,
  )
  generateDiffutilsNotices()
  return sizes
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await buildDiffutils()
  console.log(JSON.stringify(await stageDiffutils()))
}
