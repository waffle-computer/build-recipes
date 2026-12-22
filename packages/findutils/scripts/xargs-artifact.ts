import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  loadWafflifyPreparation,
  programBytesIdentity,
  runtimeBuildInputs,
  validateProgramDerivation,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
} from "@waffle-os/runtime/tooling"
import { readProgramLocaleProof } from "../../../tools/program-locales/prepare.ts"

export const workspaceRoot = resolve(import.meta.dirname, "../../..")
export const sdkLockPath = "waffle-sdk.lock.json"

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const SHA1_PATTERN = /^[a-f0-9]{40}$/
const DIGITS_PATTERN = /^\d+$/

export const XARGS_ARTIFACT_SCHEMA = "waffle-xargs-process-artifact/v2" as const

const wafflifyPreparation = await loadWafflifyPreparation()

const inputs = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  sdkLockPath,
  "packages/findutils/Cargo.toml",
  "packages/findutils/src/bin/xargs.rs",
  "packages/findutils/vendor/uutils-xargs",
  "packages/findutils/scripts/build-findutils.ts",
  "packages/findutils/scripts/build-xargs.ts",
  "packages/findutils/scripts/xargs-source.ts",
  "packages/findutils/scripts/xargs-artifact.ts",
  "packages/process-consumer",
  "tools/offline/build-paths.ts",
  "tools/program-locales",
] as const

export interface ArtifactIdentity {
  readonly sourceCommit: string
  readonly runId: string | null
  readonly runAttempt: string | null
}

export interface RecordedToolchainEnvironment {
  readonly sdkLockSha256: string
  readonly runtimeVersion: string
  readonly wasiLibcTag: string
  readonly wasiLibcSysrootSha256: string
  readonly sdkVersion: string
  readonly rustToolchain: string
  readonly rustcVersion: string
  readonly sysrootRecipe: string
  readonly libcSha256: string
  readonly processObjectSha256: string
}

export interface XargsArtifactReceipt {
  readonly schema: typeof XARGS_ARTIFACT_SCHEMA
  readonly identity: ArtifactIdentity
  readonly inputs: readonly {
    readonly path: string
    readonly blob: string
    readonly sha256: string
  }[]
  readonly environment: RecordedToolchainEnvironment
  readonly locales: unknown
  readonly guest: { readonly bytes: number; readonly sha256: string }
}

export interface VerifyXargsArtifactOptions {
  readonly root?: string
  readonly stagedDir?: string
  readonly expectedIdentity?: ArtifactIdentity
  readonly expectedEnvironment?: RecordedToolchainEnvironment
  readonly verifyRecordedEnvironmentOnly?: boolean
  readonly allowLocalIdentity?: boolean
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function git(args: readonly string[], root = workspaceRoot): string {
  return execFileSync("git", Array.from(args), { cwd: root, encoding: "utf8" }).trim()
}

export function pinnedRustToolchainChannel(root = workspaceRoot): string {
  const toml = readFileSync(resolve(root, "rust-toolchain.toml"), "utf8")
  const match = /^\s*channel\s*=\s*"([^"]+)"/m.exec(toml)
  assert.ok(match?.[1], "rust-toolchain.toml must declare channel")
  return match[1]
}

interface InstalledWasiLibcMetadata {
  readonly tag: string
  readonly wasiSdkVersion: string
  readonly wasiSdkLibcRevision: string
  readonly sysroots: Record<string, { readonly asset: string; readonly sha256: string }>
}

function installedWasiLibcMetadata(): InstalledWasiLibcMetadata {
  const runtimeRoot = runtimeBuildInputs().root
  const raw = JSON.parse(
    readFileSync(resolve(runtimeRoot, "scripts/wasi-libc.json"), "utf8"),
  ) as InstalledWasiLibcMetadata
  assert.ok(
    typeof raw.tag === "string" && raw.tag.length > 0,
    "installed wasi-libc.json missing tag",
  )
  assert.ok(
    typeof raw.wasiSdkVersion === "string" && raw.wasiSdkVersion.length > 0,
    "installed wasi-libc.json missing wasiSdkVersion",
  )
  assert.ok(
    typeof raw.sysroots?.[wasiTarget]?.sha256 === "string",
    `installed wasi-libc.json missing ${wasiTarget} sysroot sha256`,
  )
  return raw
}

export function proofIdentity(
  options: { readonly root?: string; readonly allowLocalIdentity?: boolean } = {},
): ArtifactIdentity {
  const root = options.root ?? workspaceRoot
  const head = git(["rev-parse", "HEAD"], root)
  assert.ok(SHA1_PATTERN.test(head), `Unexpected HEAD commit: ${head}`)
  const proofCommit = process.env.WAFFLE_PROOF_COMMIT
  if (proofCommit) {
    assert.ok(SHA1_PATTERN.test(proofCommit), `Invalid WAFFLE_PROOF_COMMIT: ${proofCommit}`)
    assert.equal(head, proofCommit, "checkout differs from WAFFLE_PROOF_COMMIT")
  }
  const inCi = process.env.GITHUB_ACTIONS === "true"
  if (!inCi && options.allowLocalIdentity !== false) {
    return {
      sourceCommit: head,
      runId: process.env.GITHUB_RUN_ID ?? null,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    }
  }
  const runId = process.env.GITHUB_RUN_ID
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT
  assert.ok(runId && DIGITS_PATTERN.test(runId), "GITHUB_RUN_ID required")
  assert.ok(runAttempt && DIGITS_PATTERN.test(runAttempt), "GITHUB_RUN_ATTEMPT required")
  if (!proofCommit) {
    const ghSha = process.env.GITHUB_SHA
    assert.ok(ghSha && SHA1_PATTERN.test(ghSha), "GITHUB_SHA required")
    assert.equal(head, ghSha, "checkout differs from artifact run SHA")
  }
  return { sourceCommit: head, runId, runAttempt }
}

export function githubIdentity(root = workspaceRoot): ArtifactIdentity {
  return proofIdentity({ root, allowLocalIdentity: false })
}

export function sourceInputs(paths: readonly string[], root = workspaceRoot) {
  assert.equal(
    git(["diff", "--name-only", "HEAD", "--"].concat(paths), root),
    "",
    "dirty producer inputs",
  )
  const files = git(["ls-files", "--"].concat(paths), root).split("\n").toSorted()
  assert.ok(files.length > 0 && files.every(Boolean))
  return files.map((filePath) => ({
    path: filePath,
    blob: git(["rev-parse", `HEAD:${filePath}`], root),
    sha256: sha256(readFileSync(resolve(root, filePath))),
  }))
}

export function ensureXargsSysroot(
  execute: (
    command: string,
    args: readonly string[],
    options: { cwd: string; stdio: "inherit" },
  ) => unknown = execFileSync,
  root = workspaceRoot,
  env = process.env,
): void {
  const [command, args] = wasiSysrootCommand({
    root,
    env,
    waffle: runtimeBuildInputs().root,
  })
  execute(command, args, { cwd: root, stdio: "inherit" })
}

export function captureToolchainEnvironment(root = workspaceRoot): RecordedToolchainEnvironment {
  ensureXargsSysroot(execFileSync, root)
  const sdkInputs = runtimeBuildInputs()
  const libcMeta = installedWasiLibcMetadata()
  const config = wasiBuildConfiguration({ root, waffle: sdkInputs.root }, { profile: true })
  return {
    sdkLockSha256: sha256(readFileSync(resolve(root, sdkLockPath))),
    runtimeVersion: sdkInputs.version,
    wasiLibcTag: libcMeta.tag,
    wasiLibcSysrootSha256: libcMeta.sysroots[wasiTarget]!.sha256,
    sdkVersion: readFileSync(resolve(config.sdk, "VERSION"), "utf8"),
    rustToolchain: pinnedRustToolchainChannel(root),
    rustcVersion: execFileSync("rustc", ["--version"], { cwd: root, encoding: "utf8" }).trim(),
    sysrootRecipe: config.identity,
    libcSha256: sha256(readFileSync(resolve(config.sysroot, "lib/wasm32-wasip1/libc.a"))),
    processObjectSha256: sha256(readFileSync(config.processObject)),
  }
}

export function verifyRecordedEnvironment(
  recorded: unknown,
  root = workspaceRoot,
  expected?: RecordedToolchainEnvironment,
): RecordedToolchainEnvironment {
  assert.ok(
    recorded !== null && typeof recorded === "object" && !Array.isArray(recorded),
    "artifact environment must be an object",
  )
  const env = recorded as Record<string, unknown>
  const sdkInputs = runtimeBuildInputs()
  const libcMeta = installedWasiLibcMetadata()
  const expectedLockSha = sha256(readFileSync(resolve(root, sdkLockPath)))
  const expectedRustChannel = pinnedRustToolchainChannel(root)

  assert.equal(env.sdkLockSha256, expectedLockSha, "artifact sdkLockSha256 mismatch")
  assert.equal(env.runtimeVersion, sdkInputs.version, "artifact runtimeVersion mismatch")
  assert.equal(env.wasiLibcTag, libcMeta.tag, "artifact wasiLibcTag mismatch")
  assert.equal(
    env.wasiLibcSysrootSha256,
    libcMeta.sysroots[wasiTarget]!.sha256,
    "artifact wasiLibcSysrootSha256 mismatch",
  )
  assert.ok(
    typeof env.sdkVersion === "string" &&
      env.sdkVersion.includes(libcMeta.wasiSdkVersion) &&
      env.sdkVersion.includes(libcMeta.wasiSdkLibcRevision),
    `artifact sdkVersion does not match pinned WASI SDK ${libcMeta.wasiSdkVersion}: ${String(env.sdkVersion)}`,
  )
  assert.equal(env.rustToolchain, expectedRustChannel, "artifact rustToolchain mismatch")
  assert.ok(
    typeof env.rustcVersion === "string" &&
      env.rustcVersion.startsWith(`rustc ${expectedRustChannel} `),
    `artifact rustcVersion does not match pinned Rust ${expectedRustChannel}: ${String(env.rustcVersion)}`,
  )
  assert.ok(
    typeof env.sysrootRecipe === "string" && env.sysrootRecipe.length > 0,
    "artifact sysrootRecipe missing",
  )
  assert.ok(
    typeof env.libcSha256 === "string" && SHA256_PATTERN.test(env.libcSha256),
    "artifact libcSha256 must be a sha256 hex digest",
  )
  assert.ok(
    typeof env.processObjectSha256 === "string" && SHA256_PATTERN.test(env.processObjectSha256),
    "artifact processObjectSha256 must be a sha256 hex digest",
  )
  const verified = env as unknown as RecordedToolchainEnvironment
  if (expected) {
    assert.deepEqual(
      verified,
      expected,
      "artifact toolchain environment disagrees with peer bundle",
    )
  }
  return verified
}

function buildXargsReceipt(
  bytes: Uint8Array,
  locales: unknown,
  root = workspaceRoot,
  allowLocalIdentity = true,
): XargsArtifactReceipt {
  return {
    schema: XARGS_ARTIFACT_SCHEMA,
    identity: proofIdentity({ root, allowLocalIdentity }),
    inputs: sourceInputs(inputs, root),
    environment: captureToolchainEnvironment(root),
    locales,
    guest: { bytes: bytes.length, sha256: sha256(bytes) },
  }
}

export function writeXargsArtifact(
  directory: string,
  options: { readonly root?: string; readonly allowLocalIdentity?: boolean } = {},
): XargsArtifactReceipt {
  const root = options.root ?? workspaceRoot
  const guest = resolve(root, ".build/findutils/wasm32-wasip1/release/xargs.wasm")
  verifyWasiGuest(guest, { profile: "shared" })
  const bytes = readFileSync(guest)
  const proof = buildXargsReceipt(
    bytes,
    readProgramLocaleProof(guest, "xargs"),
    root,
    options.allowLocalIdentity ?? true,
  )
  mkdirSync(directory, { recursive: true })
  copyFileSync(guest, resolve(directory, "xargs.wasm"))
  copyFileSync(`${guest}.locales.json`, resolve(directory, "xargs.wasm.locales.json"))
  writeFileSync(resolve(directory, "receipt.json"), JSON.stringify(proof, null, 2) + "\n")
  return proof
}

export function verifyXargsArtifact(
  directory: string,
  options: VerifyXargsArtifactOptions = {},
): { readonly bytes: Buffer; readonly receipt: XargsArtifactReceipt } {
  const root = options.root ?? workspaceRoot
  const wasmPath = resolve(directory, "xargs.wasm")
  const bytes = readFileSync(wasmPath)
  const parsed: unknown = JSON.parse(readFileSync(resolve(directory, "receipt.json"), "utf8"))
  assert.ok(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "xargs receipt must be a JSON object",
  )
  const actual = parsed as Record<string, unknown>
  assert.equal(actual.schema, XARGS_ARTIFACT_SCHEMA, "xargs receipt schema mismatch")

  const expectedIdentity =
    options.expectedIdentity ??
    proofIdentity({ root, allowLocalIdentity: options.allowLocalIdentity ?? true })
  assert.deepEqual(actual.identity, expectedIdentity, "xargs artifact identity mismatch")
  assert.deepEqual(actual.inputs, sourceInputs(inputs, root), "xargs artifact inputs mismatch")
  assert.deepEqual(
    actual.locales,
    readProgramLocaleProof(wasmPath, "xargs"),
    "xargs artifact locales mismatch",
  )
  assert.deepEqual(
    actual.guest,
    { bytes: bytes.length, sha256: sha256(bytes) },
    "xargs artifact guest digest mismatch",
  )

  if (options.stagedDir) {
    const stagedBytes = readFileSync(resolve(options.stagedDir, "xargs.wasm"))
    const derivation: unknown = JSON.parse(
      readFileSync(resolve(options.stagedDir, "xargs-program.json"), "utf8"),
    )
    validateProgramDerivation(derivation, stagedBytes, undefined, undefined, wafflifyPreparation)
    assert.ok(
      derivation && typeof derivation === "object" && "input" in derivation,
      "xargs derivation receipt missing input identity",
    )
    assert.deepEqual(
      derivation.input,
      programBytesIdentity(bytes),
      "xargs pair evidence raw guest differs from admitted staged xargs-program.json input",
    )
  }

  const recordedOnly = options.verifyRecordedEnvironmentOnly ?? true
  const verifiedEnv = verifyRecordedEnvironment(
    actual.environment,
    root,
    options.expectedEnvironment,
  )
  if (recordedOnly) {
    new WebAssembly.Module(bytes)
  } else {
    assert.deepEqual(
      verifiedEnv,
      captureToolchainEnvironment(root),
      "xargs artifact environment does not match local toolchain",
    )
    verifyWasiGuest(wasmPath, { profile: "shared" })
  }
  return { bytes, receipt: actual as unknown as XargsArtifactReceipt }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 3, "pass the output artifact directory")
  const proof = writeXargsArtifact(resolve(process.argv[2]!))
  console.log(JSON.stringify(proof))
}
