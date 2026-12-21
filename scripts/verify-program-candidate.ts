/** Data-only qualification. A receipt grants no permission to upload or release. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPositiveSafeInt,
  parseStrictJson,
} from "../tools/json-strict.ts"
import {
  BROWSER_ENGINES,
  FAMILY,
  validateFamilySet,
  type ReleaseProgram,
  type KnownFamily,
} from "../tools/release-schema.ts"
import {
  readCommittedSdkLock,
  sha256Hex,
  verifyRuntimeBeforeImport,
} from "../tools/runtime-bootstrap.ts"
import type {
  DownloadedNamedArtifact,
  ReleaseAssembleDownloadReceipt,
} from "./download-release-artifacts.ts"

export const CANDIDATE_FAMILIES = [
  FAMILY.GIT_WASI,
  FAMILY.JQ,
  FAMILY.PYTHON,
  FAMILY.RIPGREP,
  FAMILY.TAR,
] as const

const SCHEMA = "waffle-program-qualification/1"
const LOCAL_RUN = "local"

export interface QualificationPins {
  readonly source: string
  readonly sdk: string
  readonly linked: string
}

interface Run {
  readonly repo: string
  readonly id: string
  readonly attempt: string
}

export async function checkInstallation(
  repoRoot: string,
  source: string,
  sdk: string,
  offline = true,
) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot })
  assert.equal(
    git("rev-parse", "HEAD").toString().trim(),
    assertLowerHex40(source, "expected source"),
  )
  const path = "waffle-sdk.lock.json"
  const bytes = readFileSync(join(repoRoot, path))
  assert.equal(sha256Hex(bytes), assertLowerHex64(sdk, "expected SDK lock"), "unexpected SDK lock")
  assert.deepEqual(bytes, git("show", `${source}:${path}`), "SDK lock differs from the commit")
  const lock = readCommittedSdkLock(repoRoot)
  await verifyRuntimeBeforeImport(repoRoot, lock, {
    cacheDir: join(repoRoot, ".waffle-cache/sdk"),
    skipNetwork: offline,
  })
}

export async function checkRunArtifacts(
  record: ReleaseAssembleDownloadReceipt,
  source: string,
  run: Run,
) {
  const { browserArtifactName } = await import("./download-release-artifacts.ts")
  const { familyArtifactName } = await import("./download-family-bundles.ts")
  assert.equal(record.repo, run.repo, "wrong repository")
  assert.equal(record.pair, undefined, "unexpected pair")
  const ids = new Set<number>()
  const artifacts: readonly DownloadedNamedArtifact[] = record.families
  for (const item of artifacts.concat(record.browsers)) {
    const id = assertPositiveSafeInt(item.artifactId, "artifact ID")
    assert.ok(!ids.has(id), "duplicate artifact ID")
    ids.add(id)
    assert.match(item.zipDigest, /^sha256:[0-9a-f]{64}$/)
    assertPositiveSafeInt(item.zipBytes, "ZIP size")
  }
  for (const item of record.families)
    assert.equal(item.artifactName, familyArtifactName(item.family, source, run.id, run.attempt))
  for (const item of record.browsers) {
    assert.equal(item.artifactName, browserArtifactName(item.engine, source, run.id, run.attempt))
  }
}

export function checkLinkedInputs(
  input: string,
  families: readonly {
    readonly name: KnownFamily
    readonly programs: readonly Pick<ReleaseProgram, "id" | "derivation">[]
  }[],
  expected: string,
) {
  const linked = families.flatMap((family) =>
    family.programs.map((program) => {
      const path = join(input, "bundles", family.name, "public", program.derivation)
      const record = parseStrictJson(readFileSync(path, "utf8")) as {
        input: { bytes: number; sha256: string }
      }
      return {
        id: program.id,
        bytes: assertPositiveSafeInt(record.input.bytes, "linked bytes"),
        sha256: assertLowerHex64(record.input.sha256, "linked digest"),
      }
    }),
  )
  const actual = sha256Hex(Buffer.from(JSON.stringify(linked)))
  assert.equal(
    actual,
    assertLowerHex64(expected, "approved linked input digest"),
    "linked inputs differ from approved bytes",
  )
  return actual
}

export async function verifyProgramCandidate(input: string, pins: QualificationPins, run?: Run) {
  const repoRoot = resolve(import.meta.dirname, "..")
  await checkInstallation(repoRoot, pins.source, pins.sdk)
  // Admission imports runtime tooling. Do not evaluate it before the package comparison.
  const { RELEASE_DOWNLOAD_RECEIPT_FILENAME } = await import("./download-release-artifacts.ts")
  if (run) {
    for (const engine of BROWSER_ENGINES) {
      assert.ok(
        !existsSync(join(input, "browsers", `browser-${engine}.json`)),
        "ambiguous browser receipt",
      )
    }
  }
  const { qualifyInputs } = await import("./program-release.ts")
  const { bundles, browsers, lock, releaseFamilies, licenseGate, download } = qualifyInputs(
    repoRoot,
    pins.source,
    CANDIDATE_FAMILIES,
    {
      bundlesDir: join(input, "bundles"),
      browsersDir: join(input, "browsers"),
      expectedSdkLockSha256: pins.sdk,
      downloadReceiptPath: run ? join(input, RELEASE_DOWNLOAD_RECEIPT_FILENAME) : undefined,
      expectedRunId: run?.id ?? LOCAL_RUN,
      expectedRunAttempt: run?.attempt ?? "1",
    },
  )
  if (run) {
    assert.ok(download, "missing workflow download receipt")
    await checkRunArtifacts(download, pins.source, run)
  }
  const families = validateFamilySet(releaseFamilies, lock.runtime.waffleHostInterface, pins.source)
  const linkedSha256 = checkLinkedInputs(input, families, pins.linked)
  const manifests = bundles.map(({ manifest, manifestSha256 }) => {
    assert.equal(manifest.releaseTag, undefined, "expected an untagged candidate")
    return { family: manifest.family, inputDigest: manifest.inputDigest, manifestSha256 }
  })
  return {
    schema: SCHEMA,
    sourceCommit: pins.source,
    sdkLockSha256: pins.sdk,
    linkedSha256,
    kernelCommit: lock.runtime.kernelCommit,
    runtimeSha256: lock.runtime.sha256,
    cliArchiveSha256: lock.wafflify.sha256,
    familiesSha256: sha256Hex(Buffer.from(JSON.stringify(families))),
    licenseGate,
    manifests,
    browsers,
    downloads: download,
  }
}

function env(name: string) {
  return assertNonEmptyString(process.env[name], name)
}
if (import.meta.main) {
  if (process.argv[2] === "--preflight") {
    const root = resolve(import.meta.dirname, "..")
    await checkInstallation(root, env("CANDIDATE_SOURCE"), env("CANDIDATE_SDK"), false)
    console.log(CANDIDATE_FAMILIES.join(","))
    process.exit(0)
  }
  const run =
    process.env.GITHUB_ACTIONS === "true"
      ? {
          repo: env("GITHUB_REPOSITORY"),
          id: env("GITHUB_RUN_ID"),
          attempt: env("GITHUB_RUN_ATTEMPT"),
        }
      : undefined
  const pins = {
    source: env("CANDIDATE_SOURCE"),
    sdk: env("CANDIDATE_SDK"),
    linked: env("CANDIDATE_LINKED"),
  }
  const result = await verifyProgramCandidate(resolve(env("CANDIDATE_INPUTS")), pins, run)
  console.log(JSON.stringify(result, null, 2))
}
