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
  wasiBuildEnvironment,
  wasiTarget,
  type ProgramPreparation,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { CHECKOUT_PATH_MAP } from "../../../tools/offline/build-paths.ts"
import { familyUpstream, verifyCompiledNotices } from "../../../tools/notices/compiled-sources.ts"
import { programBuildConfiguration } from "../../../tools/program-stack.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { readOrDownloadPinnedArchive } from "../../../tools/offline/archive-download.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import {
  buildDirectory,
  familyRecipe,
  packageRoot,
  releaseDirectory,
  source,
  sourceLock,
  upstreamArchive,
  workspaceRoot,
} from "./build-config.ts"
import { generateDiffutilsNotices } from "./notices.ts"

export { packageRoot, source, workspaceRoot } from "./build-config.ts"
const patch = resolve(packageRoot, "patches/gnu-wasi.patch")
const receipt = resolve(source, ".waffle-source")
const sourceIdentity = createHash("sha256")
  .update(sourceLock.upstream.archiveSha256)
  .update(readFileSync(patch))
  .digest("hex")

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
    execFileSync("patch", ["--batch", "--forward", "-p1", "-d", scratch], {
      input: readFileSync(patch),
    })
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

export async function buildDiffutils(options: DiffutilsBuildOptions = {}) {
  const recipe = options.recipe ?? familyRecipe
  const activeBuildDir = options.buildDir ?? buildDirectory
  const activeReleaseDir = options.buildDir ? resolve(options.buildDir, "src") : releaseDirectory
  const prepare = options.prepare ?? prepareDiffutilsSource
  const execute = options.execute ?? execFileSync
  const verifier = options.verifier ?? verifyWasiGuest
  await prepare()
  const config = programBuildConfiguration(recipe, { profile: true })
  const inherited = wasiBuildEnvironment(recipe, ".build/diffutils", { profile: true })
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
  openBuildDirectory(activeBuildDir, { ...flags, source: sourceIdentity })
  execute(
    resolve(source, "configure"),
    [
      "--host=wasm32-wasip1",
      "--disable-nls",
      "--disable-rpath",
      "--without-libiconv-prefix",
      "--without-libintl-prefix",
      "gl_cv_func_strcasecmp_works=yes",
    ],
    { cwd: activeBuildDir, env, stdio: "inherit" },
  )
  execute("make", ["-C", resolve(activeBuildDir, "lib"), "-j2"], {
    cwd: workspaceRoot,
    env,
    stdio: "inherit",
  })
  if (options.execute === undefined) {
    // Automake does not relink existing executables when only LDFLAGS changes.
    rmSync(resolve(activeReleaseDir, "diff"), { force: true })
    rmSync(resolve(activeReleaseDir, "cmp"), { force: true })
  }
  execute("make", ["-C", activeReleaseDir, "-j2", "paths.h", "version.h", "diff", "cmp"], {
    cwd: workspaceRoot,
    env,
    stdio: "inherit",
  })
  verifier(resolve(activeReleaseDir, "diff"), { sdk: config.sdk, profile: "shared" })
  verifier(resolve(activeReleaseDir, "cmp"), { sdk: config.sdk, profile: "shared" })
}

interface ProgramSize {
  readonly rawBytes: number
  readonly strippedBytes: number
  readonly brotliBytes: number
  readonly strippedSha256: string
}

function stageGuest(
  program: "diff" | "cmp",
  sdk: string,
  prepare: ProgramPreparation,
): ProgramSize {
  const guest = resolve(releaseDirectory, program)
  const destination = resolve(packageRoot, `dist/${program}.wasm`)
  const derivation = stageProgram(guest, destination, { sdk, profile: "shared" }, undefined, {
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
  const config = programBuildConfiguration(familyRecipe, { profile: true })
  const programs = await withPinnedProgramPreparation((prepare) => ({
    diff: stageGuest("diff", config.sdk, prepare("diff")),
    cmp: stageGuest("cmp", config.sdk, prepare("cmp")),
  }))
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
