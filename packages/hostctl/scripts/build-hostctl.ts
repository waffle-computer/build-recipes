import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  programReleaseEnvironment,
  stageProgram,
  verifyWasiGuest,
  wasiBuildEnvironment,
  wasiCargoEnvironment,
  wasiTarget,
  type WasiBuildOptions,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { findLinkedRoute, guestVerification } from "../../../tools/linked-artifacts.ts"
import { FAMILY, HOSTCTL_PROGRAM_ID } from "../../../tools/release-schema.ts"
import { withPinnedWafflifyPreparation } from "../../../tools/wafflify-cli.ts"
import {
  familyRecipe,
  packageRoot,
  releaseDirectory,
  targetDirectory,
  workspaceRoot,
} from "./build-config.ts"

const CLI_FLAG = {
  RAW_ONLY: "--raw-only",
  OUT: "--out",
  SYSROOT: "--sysroot",
} as const

export type Execute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown

export type BuildEnvironment = (
  recipe: WasiBuildRecipe,
  targetDir: string,
  options?: WasiBuildOptions,
) => NodeJS.ProcessEnv

export interface HostctlBuildOptions {
  readonly recipe?: WasiBuildRecipe
  readonly targetDir?: string
  readonly outputPath?: string
  readonly skipSysrootPrepare?: boolean
  readonly execute?: Execute
  readonly environment?: BuildEnvironment
  readonly verifier?: typeof verifyWasiGuest
}

export function hostctlLinkedRoute() {
  const route = findLinkedRoute(FAMILY.HOSTCTL, HOSTCTL_PROGRAM_ID, wasiTarget)
  assert.ok(route, "Missing linked route for hostctl/hostctl")
  return route
}

export function buildHostctl(options: HostctlBuildOptions = {}) {
  const route = hostctlLinkedRoute()
  const recipe = options.recipe ?? familyRecipe
  const targetDir = options.targetDir ?? targetDirectory
  const execute = options.execute ?? execFileSync
  const verifier = options.verifier ?? verifyWasiGuest
  const envFactory =
    options.environment ??
    (options.skipSysrootPrepare ? wasiCargoEnvironment : wasiBuildEnvironment)
  const buildOptions: WasiBuildOptions = {
    profile: true,
    sockets: true,
  }
  const baseEnv = envFactory(recipe, targetDir, buildOptions)
  const existingFlags = baseEnv.CARGO_ENCODED_RUSTFLAGS ?? ""
  const remapFlags = [
    `--remap-path-prefix=${packageRoot}=waffle-hostctl`,
    `--remap-path-prefix=${workspaceRoot}=waffle-recipes`,
  ]
  const rustflags = existingFlags
    ? [existingFlags].concat(remapFlags).join("\x1f")
    : remapFlags.join("\x1f")
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...programReleaseEnvironment,
    CARGO_ENCODED_RUSTFLAGS: rustflags,
  }
  execute(
    "cargo",
    [
      "build",
      "--offline",
      "--locked",
      "--release",
      "--target",
      wasiTarget,
      "--manifest-path",
      resolve(packageRoot, "Cargo.toml"),
      "--bin",
      HOSTCTL_PROGRAM_ID,
      "-j2",
    ],
    {
      cwd: workspaceRoot,
      env,
      stdio: "inherit",
    },
  )
  const built = resolve(
    workspaceRoot,
    targetDir,
    wasiTarget,
    "release",
    `${HOSTCTL_PROGRAM_ID}.wasm`,
  )
  const guest = options.outputPath ?? resolve(releaseDirectory, `${HOSTCTL_PROGRAM_ID}.wasm`)
  if (guest !== built) {
    mkdirSync(dirname(guest), { recursive: true })
    copyFileSync(built, guest)
  }
  const verification = guestVerification(route)
  verifier(guest, verification)
  return { guest, verification }
}

export async function stageHostctl() {
  const { guest, verification } = buildHostctl()
  const destination = resolve(packageRoot, "dist", `${HOSTCTL_PROGRAM_ID}.wasm`)
  mkdirSync(dirname(destination), { recursive: true })
  return withPinnedWafflifyPreparation((prepare) =>
    stageProgram(guest, destination, verification, undefined, {
      prepare,
      emitReferences: false,
      ...(process.env.WASM_OPT ? { optimizerExecutable: process.env.WASM_OPT } : {}),
    }),
  )
}

function parseRawOnlyArgs(argv: readonly string[]): {
  readonly outputPath: string
  readonly sysroot?: string
} {
  let outputPath: string | undefined
  let sysroot: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === CLI_FLAG.OUT) {
      outputPath = argv[++index]
      continue
    }
    if (arg === CLI_FLAG.SYSROOT) {
      sysroot = argv[++index]
      continue
    }
    throw new Error(`Unknown --raw-only argument: ${String(arg)}`)
  }
  assert.ok(outputPath, "Missing --out <path> for --raw-only")
  return {
    outputPath: resolve(outputPath),
    ...(sysroot ? { sysroot: resolve(sysroot) } : {}),
  }
}

async function runCli(argv: readonly string[]): Promise<void> {
  if (argv[0] === CLI_FLAG.RAW_ONLY) {
    const parsed = parseRawOnlyArgs(argv.slice(1))
    const recipe: WasiBuildRecipe = parsed.sysroot
      ? { ...familyRecipe, sysroot: parsed.sysroot }
      : familyRecipe
    const scratchTarget = mkdtempSync(resolve(tmpdir(), "waffle-hostctl-raw-"))
    try {
      const built = buildHostctl({
        recipe,
        targetDir: scratchTarget,
        outputPath: parsed.outputPath,
        skipSysrootPrepare: parsed.sysroot !== undefined,
      })
      console.log(built.guest)
    } finally {
      rmSync(scratchTarget, { recursive: true, force: true })
    }
    return
  }
  assert.ok(argv.length === 0, `Unknown argument: ${String(argv[0])}`)
  await stageHostctl()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCli(process.argv.slice(2))
}
