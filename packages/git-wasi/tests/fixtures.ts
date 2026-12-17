import { execFileSync } from "node:child_process"
import { symlinkSync, chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import { nativeGitBinary, gitWasiRecipe } from "../scripts/build-git-wasi.ts"

const fixturesSourceDir = resolve(import.meta.dirname, "fixtures")

import { FixtureName, type FixtureId } from "../../../tools/threads/git-fixtures.ts"
export { FixtureName, type FixtureId }

interface FixtureSpec {
  readonly id: FixtureId
  readonly source: string
  readonly executable: boolean
}

const FIXTURE_SPECS: readonly FixtureSpec[] = [
  { id: FixtureName.CLEAN, source: "filter.c", executable: true },
  { id: FixtureName.MASK, source: "mask.c", executable: true },
  { id: FixtureName.SHELL, source: "upload-pack.c", executable: true },
  { id: FixtureName.TRUE, source: "true.c", executable: true },
  { id: FixtureName.HOOK, source: "hook.c", executable: true },
  { id: FixtureName.MARKER, source: "marker.c", executable: true },
  { id: FixtureName.TEXTCONV, source: "textconv.c", executable: true },
  { id: FixtureName.PAGER, source: "pager.c", executable: true },
  { id: FixtureName.CWD_SUCCESSOR, source: "cwd-successor.c", executable: true },
  { id: FixtureName.NOEXEC, source: "noexec.c", executable: false },
]

export interface BuiltFixtures {
  readonly root: string
  readonly nativeBinDir: string
  readonly wasmUrls: Readonly<Record<FixtureId, URL>>
  readonly nativePaths: Readonly<Record<FixtureId, string>>
  readonly cleanup: () => void
}

function scratchParent(): string {
  return (
    process.env.GIT_WASI_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? tmpdir()
  )
}

function compileTestFixture(
  spec: FixtureSpec,
  config: ReturnType<typeof wasiBuildConfiguration>,
  wasmDir: string,
  nativeBinDir: string,
): void {
  const sourcePath = resolve(fixturesSourceDir, spec.source)
  const wasmOut = resolve(wasmDir, `${spec.id}.wasm`)
  const nativeOut = resolve(nativeBinDir, spec.id)

  const wasmArgs = [
    `--target=${config.target}`,
    `--sysroot=${config.sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    sourcePath,
    "-o",
    wasmOut,
  ].concat(config.cFlags, config.cLinkFlags)
  execFileSync(config.linker, wasmArgs, { stdio: "inherit" })

  if (spec.id === FixtureName.CWD_SUCCESSOR) {
    verifyWasiGuest(wasmOut, { sdk: config.sdk, profile: "shared" })
  }

  execFileSync("cc", ["-O2", sourcePath, "-o", nativeOut], { stdio: "inherit" })
  chmodSync(nativeOut, spec.executable ? 0o755 : 0o644)
}

function fixturePaths(root: string, cleanup: () => void): BuiltFixtures {
  const nativeBinDir = resolve(root, "native-bin")
  const wasmUrls = {} as Record<FixtureId, URL>
  const nativePaths = {} as Record<FixtureId, string>
  for (const id of Object.values(FixtureName)) {
    const binary = id === FixtureName.SMUDGE ? FixtureName.CLEAN : id
    wasmUrls[id] = pathToFileURL(resolve(root, "wasm", `${binary}.wasm`))
    nativePaths[id] = resolve(nativeBinDir, id)
  }
  return { root, nativeBinDir, wasmUrls, nativePaths, cleanup }
}

/** Hang cap for a hook that compiles the fixtures; Bun's default is 5 s. */
export const GIT_FIXTURE_BUILD_TIMEOUT_MS = 120_000

export function testFixtures(): BuiltFixtures {
  const root = process.env.GIT_WASI_FIXTURES
  return root ? fixturePaths(root, () => {}) : buildTestFixtures()
}

export function buildTestFixtures(): BuiltFixtures {
  const recipe = { ...gitWasiRecipe, target: wasiTarget }
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe)
  execFileSync(sysrootCmd, sysrootArgs, { cwd: gitWasiRecipe.root, stdio: "inherit" })

  const parent = scratchParent()
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "waffle-git-fixtures-"))
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const wasmDir = resolve(root, "wasm")
    const nativeBinDir = resolve(root, "native-bin")
    mkdirSync(wasmDir, { recursive: true })
    mkdirSync(nativeBinDir, { recursive: true })

    for (const spec of FIXTURE_SPECS) compileTestFixture(spec, config, wasmDir, nativeBinDir)
    symlinkSync(nativeGitBinary, resolve(nativeBinDir, "git-upload-pack"))
    symlinkSync(FixtureName.CLEAN, resolve(nativeBinDir, FixtureName.SMUDGE))
    return fixturePaths(root, cleanup)
  } catch (error) {
    cleanup()
    throw error
  }
}
