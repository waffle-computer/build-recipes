import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  loadWafflifyPreparation,
  programBytesIdentity,
  validateProgramDerivation,
  verifyWasiGuest,
} from "@waffle-os/runtime/tooling"
import { readProgramLocaleProof } from "../../../tools/program-locales/prepare.ts"
import {
  captureToolchainEnvironment,
  proofIdentity,
  sdkLockPath,
  sha256,
  sourceInputs,
  verifyRecordedEnvironment,
  verifyXargsArtifact,
  workspaceRoot,
  type ArtifactIdentity,
  type RecordedToolchainEnvironment,
} from "../../findutils/scripts/xargs-artifact.ts"
import { verificationOptions } from "./programs.ts"

export const ECHO_EVIDENCE_SCHEMA = "waffle-echo-pair-evidence/v1" as const
export const ECHO_XARGS_PAIR_SCHEMA = "waffle-echo-xargs-qualified-pair/v2" as const

const wafflifyPreparation = await loadWafflifyPreparation()

const echoInputPaths = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  sdkLockPath,
  "packages/coreutils/crates/echo",
  "packages/coreutils/scripts/build-echo.ts",
  "packages/coreutils/scripts/build-family.ts",
  "packages/coreutils/scripts/build-config.ts",
  "packages/coreutils/scripts/programs.ts",
  "packages/coreutils/scripts/echo-artifact.ts",
  "packages/coreutils/provenance/echo.source.json",
  "tools/offline/build-paths.ts",
  "tools/program-locales",
] as const

export interface EchoPairEvidenceReceipt {
  readonly schema: typeof ECHO_EVIDENCE_SCHEMA
  readonly identity: ArtifactIdentity
  readonly echoInputs: readonly {
    readonly path: string
    readonly blob: string
    readonly sha256: string
  }[]
  readonly environment: RecordedToolchainEnvironment
  readonly locales: unknown
  readonly echoGuest: { readonly bytes: number; readonly sha256: string }
  readonly echoStaged: { readonly bytes: number; readonly sha256: string }
  readonly echoSymbols: { readonly bytes: number; readonly sha256: string }
}

export function writeEchoPairEvidence(
  directory: string,
  options: { readonly root?: string; readonly allowLocalIdentity?: boolean } = {},
): EchoPairEvidenceReceipt {
  const root = options.root ?? workspaceRoot
  const guest = resolve(root, ".build/coreutils/wasm32-wasip1/release/echo.wasm")
  const staged = resolve(root, "packages/coreutils/dist/echo.wasm")
  const derivationPath = resolve(root, "packages/coreutils/dist/echo-program.json")
  const symbolsPath = resolve(root, "packages/coreutils/dist/echo-symbols.json")

  verifyWasiGuest(guest, verificationOptions("echo"))
  const rawBytes = readFileSync(guest)
  const stagedBytes = readFileSync(staged)
  const derivation: unknown = JSON.parse(readFileSync(derivationPath, "utf8"))
  const symbolsBytes = readFileSync(symbolsPath)

  validateProgramDerivation(derivation, stagedBytes, undefined, symbolsBytes, wafflifyPreparation)
  assert.ok(derivation && typeof derivation === "object" && "input" in derivation)
  assert.deepEqual(derivation.input, programBytesIdentity(rawBytes))

  const receipt: EchoPairEvidenceReceipt = {
    schema: ECHO_EVIDENCE_SCHEMA,
    identity: proofIdentity({ root, allowLocalIdentity: options.allowLocalIdentity ?? true }),
    echoInputs: sourceInputs(echoInputPaths, root),
    environment: captureToolchainEnvironment(root),
    locales: readProgramLocaleProof(guest, "echo"),
    echoGuest: { bytes: rawBytes.length, sha256: sha256(rawBytes) },
    echoStaged: { bytes: stagedBytes.length, sha256: sha256(stagedBytes) },
    echoSymbols: { bytes: symbolsBytes.length, sha256: sha256(symbolsBytes) },
  }

  mkdirSync(directory, { recursive: true })
  copyFileSync(guest, resolve(directory, "echo.wasm"))
  copyFileSync(`${guest}.locales.json`, resolve(directory, "echo.wasm.locales.json"))
  copyFileSync(symbolsPath, resolve(directory, "echo-symbols.json"))
  writeFileSync(resolve(directory, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n")
  return receipt
}

export function verifyEchoPairEvidence(
  evidenceDir: string,
  stagedDir: string,
  options: {
    readonly root?: string
    readonly expectedIdentity?: ArtifactIdentity
    readonly expectedEnvironment?: RecordedToolchainEnvironment
    readonly verifyRecordedEnvironmentOnly?: boolean
    readonly allowLocalIdentity?: boolean
  } = {},
): EchoPairEvidenceReceipt {
  const root = options.root ?? workspaceRoot
  const recordedOnly = options.verifyRecordedEnvironmentOnly ?? true
  const rawPath = resolve(evidenceDir, "echo.wasm")
  const rawBytes = readFileSync(rawPath)
  const stagedBytes = readFileSync(resolve(stagedDir, "echo.wasm"))
  const derivation: unknown = JSON.parse(
    readFileSync(resolve(stagedDir, "echo-program.json"), "utf8"),
  )
  const symbolsBytes = readFileSync(resolve(stagedDir, "echo-symbols.json"))
  const evidenceSymbols = readFileSync(resolve(evidenceDir, "echo-symbols.json"))
  assert.deepEqual(evidenceSymbols, symbolsBytes, "echo pair evidence symbols differ from staged")

  if (recordedOnly) {
    new WebAssembly.Module(rawBytes)
  } else {
    verifyWasiGuest(rawPath, verificationOptions("echo"))
  }
  validateProgramDerivation(derivation, stagedBytes, undefined, symbolsBytes, wafflifyPreparation)
  assert.ok(derivation && typeof derivation === "object" && "input" in derivation)
  assert.deepEqual(derivation.input, programBytesIdentity(rawBytes))

  const parsed: unknown = JSON.parse(readFileSync(resolve(evidenceDir, "receipt.json"), "utf8"))
  assert.ok(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "echo pair receipt must be a JSON object",
  )
  const actual = parsed as Record<string, unknown>
  assert.equal(actual.schema, ECHO_EVIDENCE_SCHEMA, "echo pair receipt schema mismatch")

  const expectedIdentity =
    options.expectedIdentity ??
    proofIdentity({ root, allowLocalIdentity: options.allowLocalIdentity ?? true })
  assert.deepEqual(actual.identity, expectedIdentity, "echo pair receipt identity mismatch")
  assert.deepEqual(
    actual.echoInputs,
    sourceInputs(echoInputPaths, root),
    "echo pair inputs mismatch",
  )
  assert.deepEqual(
    actual.locales,
    readProgramLocaleProof(rawPath, "echo"),
    "echo pair locales mismatch",
  )
  assert.deepEqual(
    actual.echoGuest,
    { bytes: rawBytes.length, sha256: sha256(rawBytes) },
    "echo pair raw digest mismatch",
  )
  assert.deepEqual(
    actual.echoStaged,
    { bytes: stagedBytes.length, sha256: sha256(stagedBytes) },
    "echo pair staged digest mismatch",
  )
  assert.deepEqual(
    actual.echoSymbols,
    { bytes: symbolsBytes.length, sha256: sha256(symbolsBytes) },
    "echo pair symbols digest mismatch",
  )
  const verifiedEnv = verifyRecordedEnvironment(
    actual.environment,
    root,
    options.expectedEnvironment,
  )
  if (!recordedOnly) {
    assert.deepEqual(
      verifiedEnv,
      captureToolchainEnvironment(root),
      "echo pair environment does not match local toolchain",
    )
  }
  return actual as unknown as EchoPairEvidenceReceipt
}

export function writeEchoXargsPairReceipt(options: {
  readonly xargsDir: string
  readonly echoEvidenceDir?: string
  readonly echoStagedDir?: string
  readonly outputDir: string
  readonly root?: string
  readonly verifyRecordedEnvironmentOnly?: boolean
  readonly allowLocalIdentity?: boolean
}) {
  const root = options.root ?? workspaceRoot
  const echoStagedDir = options.echoStagedDir ?? resolve(root, "packages/coreutils/dist")
  const echoEvidence = options.echoEvidenceDir
    ? verifyEchoPairEvidence(options.echoEvidenceDir, echoStagedDir, {
        root,
        verifyRecordedEnvironmentOnly: options.verifyRecordedEnvironmentOnly ?? true,
        allowLocalIdentity: options.allowLocalIdentity,
      })
    : writeEchoPairEvidence(resolve(options.outputDir, "echo-evidence"), {
        root,
        allowLocalIdentity: options.allowLocalIdentity,
      })
  const xargs = verifyXargsArtifact(options.xargsDir, {
    root,
    expectedIdentity: echoEvidence.identity,
    expectedEnvironment: echoEvidence.environment,
    verifyRecordedEnvironmentOnly: options.verifyRecordedEnvironmentOnly ?? true,
    allowLocalIdentity: options.allowLocalIdentity,
  })
  const proof = {
    schema: ECHO_XARGS_PAIR_SCHEMA,
    identity: echoEvidence.identity,
    echo: echoEvidence,
    xargs: xargs.receipt,
    acceptance:
      "actual echo WASI direct flags/bytes/closed-fd controls; before127/after0 real xargs pipe; grouping/argv; cancellation after echo output on open input; cleanup",
  }
  mkdirSync(options.outputDir, { recursive: true })
  writeFileSync(resolve(options.outputDir, "receipt.json"), JSON.stringify(proof, null, 2) + "\n")
  return proof
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const xargsDir = process.env.ECHO_XARGS_ARTIFACT
  assert.ok(xargsDir, "same-run qualified xargs artifact required (ECHO_XARGS_ARTIFACT)")
  const proof = writeEchoXargsPairReceipt({
    xargsDir,
    echoEvidenceDir: process.env.ECHO_EVIDENCE_DIR,
    echoStagedDir: process.env.ECHO_COREUTILS_DIST,
    outputDir: resolve(workspaceRoot, ".build/echo-artifact"),
  })
  console.log(JSON.stringify(proof))
}
