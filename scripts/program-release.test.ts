import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  createDeterministicTarGz,
  readDeterministicTarGzEntries,
  stageProgram,
} from "@waffle-os/runtime/tooling"
import { acceptanceCasesForFamilies } from "../tools/family-acceptance.ts"
import {
  FAMILY_BUNDLE_SCHEMA,
  type FamilyBundleEvidenceFile,
  type FamilyBundleManifest,
  type FamilyBundlePublicFile,
} from "../tools/family-bundle.ts"
import {
  deriveUpstreamsFromSourceLock,
  FAMILY_LICENSE_METADATA,
  QUALIFICATION_MODE,
  requiredGatesForFamily,
} from "../tools/family-spec.ts"
import { admitProgramArtifacts } from "../tools/program-admission.ts"
import { collectFamilySpdxClosure } from "../tools/program-license-closure.ts"
import { wasiLibcNotices } from "../tools/notices/library-notices.ts"
import { sourceDirections } from "../tools/notices/public-notices.ts"
import { fetchLibcSource } from "../tools/offline/libc-source-fixture.ts"
import { buildCorrespondingSourceArchive } from "../tools/program-source-archive.ts"
import {
  computeFamilyInputDigest,
  requiredSourceInputsForFamily,
} from "../tools/staged-cache/program-key.ts"
import {
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  expectedMediaTypeForFilename,
  FAMILY,
  RELEASE_OPERATIONS,
  WASI_TARGETS,
  type CanonicalFamily,
} from "../tools/release-schema.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import { deriveWafflifyReleaseUrl } from "../tools/sdk-lock.ts"
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  withPinnedProgramPreparation,
} from "../tools/wafflify-cli.ts"
import {
  BROWSER_RECEIPT_SCHEMA,
  expectedConsumerPayloadFilenames,
  verifyConsumerQualificationEntries,
  type FamilyConsumerQualificationReceipt,
  type QualificationPolicyTable,
} from "./browser-qualification-receipt.ts"
import { PAIR_PEERS } from "./ci-plan.ts"
import {
  HARDWARE_RECEIPT_ROOT,
  HARDWARE_RECEIPT_SCHEMA,
  HARDWARE_VERDICT,
} from "./hardware-qualification-receipt.ts"
import {
  HARDWARE_PROFILE,
  NO_HARDWARE_REQUIREMENT,
  ORDINARY_EXIT_KIND,
  PROBE_OUTCOME,
  QUALIFICATION_POLICY_BY_FAMILY,
  REFUSAL_REASON,
  refuseExpectation,
  RUN_EXPECTATION,
  RUN_THREW_EXIT_KIND,
  type KnownLimitation,
  type ProbeExpectation,
} from "./qualification-policy.ts"
import type { GitHubArtifact } from "./download-family-bundles.ts"
import {
  assembledArtifactName,
  browserArtifactName,
  pairArtifactName,
  RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
  selectAssembleArtifacts,
  selectAssembledArtifactForPublish,
} from "./download-release-artifacts.ts"
import { PAIR_QUALIFICATION_SCHEMA } from "./pair-qualify.ts"
import { assembleProgramRelease, verifyPairQualificationReceipt } from "./program-release.ts"
import { computeReleaseSums, releaseFiles } from "./program-registry.ts"
import {
  parseReleaseFamiliesSelection,
  parseReleaseTagVersion,
  verifyCleanAnnotatedTagCheckout,
  verifyKernelRelayReleaseIdentity,
} from "./program-release-preflight.ts"

/** The tests run many Git commands, which can take seconds on a busy machine. */
setDefaultTimeout(60_000)

const REPO_ROOT = resolve(import.meta.dirname, "..")

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ])
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", Array.from(args), { cwd, encoding: "utf8" }).trim()
}

function makeArtifact(id: number, name: string, expired = false): GitHubArtifact {
  return {
    id,
    name,
    expired,
    digest: `sha256:${"a".repeat(64)}`,
    archive_download_url: `https://api.github.com/artifacts/${id}/zip`,
  }
}

function runGitTagPreflightChecks(): void {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-preflight-git-"))
  try {
    runGit(scratch, ["init", "-b", "main"])
    runGit(scratch, ["config", "user.email", "test@waffleos.dev"])
    runGit(scratch, ["config", "user.name", "Waffle Test"])
    mkdirSync(join(scratch, "scripts"), { recursive: true })
    writeFileSync(join(scratch, "scripts/program-release.ts"), "export const v = 1\n")
    runGit(scratch, ["add", "-A"])
    runGit(scratch, ["commit", "-m", "initial"])
    const c1 = runGit(scratch, ["rev-parse", "HEAD"])
    runGit(scratch, ["tag", "programs-v0.0.1"]) // lightweight tag -> must be rejected!
    runGit(scratch, ["tag", "-a", "programs-v0.0.2", "-m", "annotated release"])
    runGit(scratch, ["update-ref", "refs/remotes/origin/main", c1])

    assert.throws(
      () => verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.1"),
      /must be an annotated tag/,
    )
    const ok = verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2", { workflowSha: c1 })
    expect(ok.sourceCommit).toBe(c1)
    expect(ok.version).toBe("0.0.2")

    // Dirty tree must fail closed.
    writeFileSync(join(scratch, "dirty.txt"), "x\n")
    assert.throws(
      () => verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2"),
      /Refusing dirty checkout/,
    )
    rmSync(join(scratch, "dirty.txt"))

    // Unrelated commit ahead of the tag on main (distinct tag vs dispatch commit) succeeds in dispatch mode!
    writeFileSync(join(scratch, "README.md"), "# docs note\n")
    runGit(scratch, ["add", "-A"])
    runGit(scratch, ["commit", "-m", "docs note ahead of tag"])
    const cDocs = runGit(scratch, ["rev-parse", "HEAD"])
    runGit(scratch, ["update-ref", "refs/remotes/origin/main", cDocs])
    const behindTag = verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2", {
      workflowSha: cDocs,
      workflowRef: "refs/heads/main",
      requireHeadAtTag: false,
    })
    expect(behindTag.sourceCommit).toBe(c1)
    assert.throws(
      () =>
        verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2", {
          workflowSha: cDocs,
          workflowRef: "refs/heads/feature",
          requireHeadAtTag: false,
        }),
      /must be dispatched from refs\/heads\/main/,
    )

    // Workflow parity mismatch against a nested composite action (.github/actions/ubuntu-main-archive) must fail closed.
    mkdirSync(join(scratch, ".github/actions/ubuntu-main-archive"), { recursive: true })
    writeFileSync(join(scratch, ".github/actions/ubuntu-main-archive/action.yml"), "name: v2\n")
    runGit(scratch, ["add", "-A"])
    runGit(scratch, ["commit", "-m", "update nested composite action"])
    const cNestedAction = runGit(scratch, ["rev-parse", "HEAD"])
    runGit(scratch, ["update-ref", "refs/remotes/origin/main", cNestedAction])
    assert.throws(
      () =>
        verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2", {
          workflowSha: cNestedAction,
          workflowRef: "refs/heads/main",
          requireHeadAtTag: false,
        }),
      /differs from dispatch workflow commit[\s\S]*ubuntu-main-archive/,
    )

    // Workflow parity mismatch against a publisher helper import (tools/json-strict.ts) must fail closed.
    runGit(scratch, ["checkout", "-q", "-B", "main", cDocs])
    mkdirSync(join(scratch, "tools"), { recursive: true })
    writeFileSync(join(scratch, "tools/json-strict.ts"), "export const strict = 2\n")
    runGit(scratch, ["add", "-A"])
    runGit(scratch, ["commit", "-m", "update publisher import"])
    const cToolImport = runGit(scratch, ["rev-parse", "HEAD"])
    runGit(scratch, ["update-ref", "refs/remotes/origin/main", cToolImport])
    assert.throws(
      () =>
        verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2", {
          workflowSha: cToolImport,
          workflowRef: "refs/heads/main",
          requireHeadAtTag: false,
        }),
      /differs from dispatch workflow commit[\s\S]*tools\/json-strict\.ts/,
    )

    // Workflow parity mismatch against a newer commit editing scripts/program-release.ts must fail closed.
    writeFileSync(join(scratch, "scripts/program-release.ts"), "export const v = 2\n")
    runGit(scratch, ["add", "-A"])
    runGit(scratch, ["commit", "-m", "update publisher"])
    const c2 = runGit(scratch, ["rev-parse", "HEAD"])
    runGit(scratch, ["update-ref", "refs/remotes/origin/main", c2])
    runGit(scratch, ["checkout", "-q", c1])
    assert.throws(
      () => verifyCleanAnnotatedTagCheckout(scratch, "programs-v0.0.2", { workflowSha: c2 }),
      /differs from dispatch workflow commit/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function buildMockRelayAssetResponse(
  realWafflifyBytes: Buffer,
  remoteAssetBytes?: Uint8Array<ArrayBuffer>,
  remoteAssetStatus?: number,
): Response {
  if (remoteAssetStatus && remoteAssetStatus !== 200) {
    return new Response("Error", { status: remoteAssetStatus })
  }
  if (remoteAssetBytes) return new Response(remoteAssetBytes, { status: 200 })
  const copy = new Uint8Array(new ArrayBuffer(realWafflifyBytes.byteLength))
  copy.set(realWafflifyBytes)
  return new Response(copy, { status: 200 })
}

async function runKernelRelayIdentityChecks(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const expectedAssetUrl = deriveWafflifyReleaseUrl(lock.wafflify.tag, lock.wafflify.filename)
  const sdkArchivesDir = join(defaultSdkCacheDir(REPO_ROOT), "archives")
  const realWafflifyBytes = readFileSync(
    join(sdkArchivesDir, `${lock.wafflify.sha256}-${lock.wafflify.filename}`),
  )
  let remoteDownloadCount = 0

  const makeMockFetch = (
    overrides: {
      readonly peeledSha?: string
      readonly draft?: boolean
      readonly assetSize?: number
      readonly assetDigest?: string | null
      readonly assetState?: string
      readonly assetUrl?: string
      readonly remoteAssetBytes?: Uint8Array<ArrayBuffer>
      readonly remoteAssetStatus?: number
    } = {},
  ): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const url = requestUrl(input)
      if (url.includes("/git/ref/tags/")) {
        return new Response(JSON.stringify({ object: { type: "tag", sha: "9".repeat(40) } }), {
          status: 200,
        })
      }
      if (url.includes("/git/tags/")) {
        return new Response(
          JSON.stringify({ object: { sha: overrides.peeledSha ?? lock.runtime.kernelCommit } }),
          { status: 200 },
        )
      }
      if (url.includes("/releases/tags/")) {
        const digestValue =
          "assetDigest" in overrides ? overrides.assetDigest : `sha256:${lock.wafflify.sha256}`
        return new Response(
          JSON.stringify({
            draft: overrides.draft ?? false,
            tag_name: lock.wafflify.tag,
            assets: [
              {
                name: lock.wafflify.filename,
                state: overrides.assetState ?? "uploaded",
                size: overrides.assetSize ?? lock.wafflify.bytes,
                ...(digestValue !== undefined ? { digest: digestValue } : {}),
                browser_download_url: overrides.assetUrl ?? expectedAssetUrl,
              },
            ],
          }),
          { status: 200 },
        )
      }
      const githubSlashAssetUrl = expectedAssetUrl.replace("%2F", "/")
      if (url === expectedAssetUrl || url === githubSlashAssetUrl) {
        remoteDownloadCount += 1
        return buildMockRelayAssetResponse(
          realWafflifyBytes,
          overrides.remoteAssetBytes,
          overrides.remoteAssetStatus,
        )
      }
      return new Response("Not Found", { status: 404 })
    }) as typeof fetch

  await verifyKernelRelayReleaseIdentity(lock, { fetchImpl: makeMockFetch() })
  expect(remoteDownloadCount).toBe(0)

  // GitHub's REST API encodes "@" as "%40" while leaving "/" unencoded in scoped tag URLs.
  const githubSlashAssetUrl = expectedAssetUrl.replace("%2F", "/")
  await verifyKernelRelayReleaseIdentity(lock, {
    fetchImpl: makeMockFetch({ assetUrl: githubSlashAssetUrl }),
  })
  // Missing digest with GitHub's slash spelling must also independently fetch and hash remote bytes.
  await verifyKernelRelayReleaseIdentity(lock, {
    fetchImpl: makeMockFetch({ assetUrl: githubSlashAssetUrl, assetDigest: null }),
  })
  expect(remoteDownloadCount).toBe(1)

  const invalidAssetUrls = [
    `${githubSlashAssetUrl}?`,
    `${githubSlashAssetUrl}?token=leak`,
    `${githubSlashAssetUrl}#`,
    `${githubSlashAssetUrl}#frag`,
    githubSlashAssetUrl.replace("https://github.com/", "https://user:pass@github.com/"),
    githubSlashAssetUrl.replace("https://github.com/", "https://evil.invalid/"),
    githubSlashAssetUrl.replace("/releases/download/", "/releases/../releases/download/"),
    githubSlashAssetUrl.replace("/releases/download/", "/releases\\download/"),
    githubSlashAssetUrl.replace(lock.wafflify.filename, "other-wafflify.tar.gz"),
    githubSlashAssetUrl.replace(encodeURIComponent(lock.runtime.version), "0.0.0"),
  ]
  for (const invalidUrl of invalidAssetUrls) {
    await assert.rejects(
      verifyKernelRelayReleaseIdentity(lock, {
        fetchImpl: makeMockFetch({ assetUrl: invalidUrl }),
      }),
      /URL .* !== expected/,
    )
  }

  // Missing/null digest with %2F spelling must also independently fetch and hash remote bytes.
  await verifyKernelRelayReleaseIdentity(lock, {
    fetchImpl: makeMockFetch({ assetDigest: null }),
  })
  expect(remoteDownloadCount).toBe(2)

  const tamperedRemote = new Uint8Array(new ArrayBuffer(realWafflifyBytes.byteLength))
  tamperedRemote.set(realWafflifyBytes)
  tamperedRemote[0] = (tamperedRemote[0]! ^ 0xff) & 0xff
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, {
      fetchImpl: makeMockFetch({ assetDigest: null, remoteAssetBytes: tamperedRemote }),
    }),
    /Remote wafflify asset .* sha256 !== locked/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, {
      fetchImpl: makeMockFetch({ assetDigest: "", remoteAssetStatus: 503 }),
    }),
    /Failed to verify remote wafflify asset/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, {
      fetchImpl: makeMockFetch({ peeledSha: "0".repeat(40) }),
    }),
    /Peeled kernel relay tag .* !== locked runtime\.kernelCommit/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, { fetchImpl: makeMockFetch({ draft: true }) }),
    /must not be a draft/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, { fetchImpl: makeMockFetch({ assetState: "starter" }) }),
    /must be "uploaded"/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, {
      fetchImpl: makeMockFetch({ assetUrl: "https://example.invalid/wafflify.tar.gz" }),
    }),
    /URL .* !== expected/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, { fetchImpl: makeMockFetch({ assetSize: 123 }) }),
    /size 123 !== locked/,
  )
  await assert.rejects(
    verifyKernelRelayReleaseIdentity(lock, {
      fetchImpl: makeMockFetch({ assetDigest: `sha256:${"0".repeat(64)}` }),
    }),
    /digest .* !== locked/,
  )
}

function runAttemptArtifactSelectionChecks(): void {
  const sha = "a".repeat(40)
  const runId = "777"
  const attempt = "2"
  const families = [FAMILY.AWK, FAMILY.COREUTILS] as const
  const validArtifacts: GitHubArtifact[] = [
    makeArtifact(1, `family-awk-${sha}-${runId}-${attempt}`),
    makeArtifact(2, `family-coreutils-${sha}-${runId}-${attempt}`),
    makeArtifact(3, browserArtifactName("chromium", sha, runId, attempt)),
    makeArtifact(4, browserArtifactName("firefox", sha, runId, attempt)),
    makeArtifact(5, browserArtifactName("webkit", sha, runId, attempt)),
    makeArtifact(6, pairArtifactName(sha, runId, attempt)),
  ]
  const selected = selectAssembleArtifacts(validArtifacts, {
    sha,
    runId,
    runAttempt: attempt,
    families,
  })
  expect(selected.families).toHaveLength(2)
  expect(selected.browsers).toHaveLength(3)
  expect(selected.pair?.id).toBe(6)

  // Stale prior-attempt release artifacts in the same run must be rejected with fresh-dispatch guidance.
  assert.throws(
    () =>
      selectAssembleArtifacts(
        validArtifacts.concat([makeArtifact(99, `family-awk-${sha}-${runId}-1`)]),
        { sha, runId, runAttempt: attempt, families },
      ),
    /fresh workflow_dispatch/,
  )

  // Missing webkit browser artifact (mixed / partial attempt) fails with fresh-dispatch guidance.
  assert.throws(
    () =>
      selectAssembleArtifacts(
        validArtifacts.filter((item) => item.id !== 5),
        { sha, runId, runAttempt: attempt, families },
      ),
    /fresh workflow_dispatch/,
  )

  // Unexpected same-attempt family or browser artifact fails closed.
  assert.throws(
    () =>
      selectAssembleArtifacts(
        validArtifacts.concat([makeArtifact(7, `family-grep-${sha}-${runId}-${attempt}`)]),
        { sha, runId, runAttempt: attempt, families },
      ),
    /Found unexpected family artifacts/,
  )
  assert.throws(
    () =>
      selectAssembleArtifacts(
        validArtifacts.concat([makeArtifact(8, `browser-extra-${sha}-${runId}-${attempt}`)]),
        { sha, runId, runAttempt: attempt, families },
      ),
    /Unexpected release artifact/,
  )

  // Publish assembled artifact lookup requires exact ID, exact canonical name, and no extra assembled artifacts.
  const assembled = makeArtifact(42, assembledArtifactName(sha, runId, attempt))
  expect(
    selectAssembledArtifactForPublish([assembled], {
      sha,
      runId,
      runAttempt: attempt,
      artifactId: 42,
    }).id,
  ).toBe(42)
  assert.throws(
    () =>
      selectAssembledArtifactForPublish([assembled], {
        sha,
        runId,
        runAttempt: attempt,
        artifactId: 43,
      }),
    /Assembled artifact ID 42 disagrees with expected 43/,
  )
  assert.throws(
    () =>
      selectAssembledArtifactForPublish(
        [assembled, makeArtifact(41, assembledArtifactName(sha, runId, "1"))],
        { sha, runId, runAttempt: attempt, artifactId: 42 },
      ),
    /Unexpected extra assembled release artifact/,
  )
}

function makeFamilyConsumerReceipt(
  family: CanonicalFamily,
  overrides: {
    readonly programId?: string
    readonly probe?: string
    readonly expectation?: ProbeExpectation
    readonly exitKind?: string
    readonly status?: number
    readonly failureRejected?: boolean
    readonly httpErrorRejectedAsIntegrity?: boolean
    readonly disposed?: boolean
    readonly fetchedUrls?: readonly string[]
    readonly rawFetchedUrls?: readonly string[]
    readonly gzipFetchedUrls?: readonly string[]
  } = {},
): FamilyConsumerQualificationReceipt {
  const probe = QUALIFICATION_POLICY_BY_FAMILY[family].probes[0]!
  const programId = overrides.programId ?? probe.programId
  const payloadUrls = expectedConsumerPayloadFilenames(family).map(
    (filename) => `http://127.0.0.1/assets/${filename}`,
  )
  return {
    family,
    probe: overrides.probe ?? probe.name,
    programId,
    raw: {
      transport: "raw",
      expectation: overrides.expectation ?? RUN_EXPECTATION,
      exitKind: overrides.exitKind ?? ORDINARY_EXIT_KIND,
      status: overrides.status ?? 0,
      fetchedUrls:
        overrides.rawFetchedUrls ??
        overrides.fetchedUrls ??
        [`http://127.0.0.1/assets/${programId}.wasm`].concat(payloadUrls),
      failureRejected: overrides.failureRejected ?? true,
      failureMessage: "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch: x !== y",
      httpErrorRejectedAsIntegrity: overrides.httpErrorRejectedAsIntegrity ?? false,
      httpErrorMessage: "HTTP_ERROR: Payload fetch failed: HTTP 404",
      disposed: overrides.disposed ?? true,
    },
    gzip: {
      transport: "gzip",
      expectation: overrides.expectation ?? RUN_EXPECTATION,
      exitKind: overrides.exitKind ?? ORDINARY_EXIT_KIND,
      status: overrides.status ?? 0,
      fetchedUrls:
        overrides.gzipFetchedUrls ??
        overrides.fetchedUrls ??
        [`http://127.0.0.1/assets/${programId}.wasm.gz`].concat(payloadUrls),
      failureRejected: true,
      failureMessage: "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch: x !== y",
      httpErrorRejectedAsIntegrity: false,
      httpErrorMessage: "HTTP_ERROR: Payload fetch failed: HTTP 404",
      disposed: true,
    },
  }
}

function writeBrowserReceiptFixture(
  browsersDir: string,
  engine: (typeof BROWSER_ENGINES)[number],
  params: {
    readonly sdkLockSha256: string
    readonly manifestSha256: string
    readonly runId: string
    readonly runAttempt: string
    readonly version: string
    readonly artifactId: number
    readonly artifactName: string
    readonly artifactZipDigest: string
    readonly completedCases?: readonly string[]
    readonly consumerFailureRejected?: boolean
    readonly consumerQualification?: readonly FamilyConsumerQualificationReceipt[]
  },
): void {
  const receipt = {
    schema: BROWSER_RECEIPT_SCHEMA,
    engine,
    version: params.version,
    playwright: "1.65.2",
    browserBuild: "1",
    platform: "linux",
    arch: "x64",
    bun: "1.4.4",
    sdkLockSha256: params.sdkLockSha256,
    families: [
      {
        family: FAMILY.AWK,
        manifestSha256: params.manifestSha256,
        runId: params.runId,
        runAttempt: params.runAttempt,
        artifactId: params.artifactId,
        artifactName: params.artifactName,
        artifactZipDigest: params.artifactZipDigest,
      },
    ],
    completedCases:
      params.completedCases ?? acceptanceCasesForFamilies([FAMILY.AWK]).map((entry) => entry.name),
    fetchedPrograms: ["awk"],
    observedAssetFetches: ["/dist/awk/awk.wasm"],
    workers: [],
    consumerQualification: params.consumerQualification ?? [
      makeFamilyConsumerReceipt(FAMILY.AWK, {
        failureRejected: params.consumerFailureRejected ?? true,
      }),
    ],
  }
  writeFileSync(
    join(browsersDir, `browser-${engine}.json`),
    `${JSON.stringify(receipt, null, 2)}\n`,
  )
}

function writeDownloadReceiptFixture(
  destPath: string,
  params: {
    readonly sha: string
    readonly runId: string
    readonly runAttempt: string
    readonly awkArtifactId: number
    readonly awkZipDigest: string
  },
): void {
  const receipt = {
    schema: RELEASE_DOWNLOAD_RECEIPT_SCHEMA,
    repo: "waffle-computer/build-recipes",
    runId: params.runId,
    runAttempt: params.runAttempt,
    sha: params.sha,
    families: [
      {
        family: FAMILY.AWK,
        artifactId: params.awkArtifactId,
        artifactName: `family-awk-${params.sha}-${params.runId}-${params.runAttempt}`,
        zipDigest: params.awkZipDigest,
        zipBytes: 1234,
      },
    ],
    browsers: BROWSER_ENGINES.map((engine, index) => ({
      engine,
      artifactId: params.awkArtifactId + 10 + index,
      artifactName: browserArtifactName(engine, params.sha, params.runId, params.runAttempt),
      zipDigest: `sha256:${String(index + 1).repeat(64)}`,
      zipBytes: 512,
    })),
  }
  writeFileSync(destPath, `${JSON.stringify(receipt, null, 2)}\n`)
}

function buildAwkEvidenceFiles(params: {
  readonly spdxJson: string
  readonly receiptJson: string
  readonly sourceFilename: string
  readonly sourceBytes: Uint8Array
  readonly sizesJson?: string
}): FamilyBundleEvidenceFile[] {
  const list: FamilyBundleEvidenceFile[] = [
    {
      path: "evidence/source-receipt.json",
      bytes: Buffer.byteLength(params.receiptJson, "utf8"),
      sha256: sha256Hex(params.receiptJson),
    },
    {
      path: "evidence/spdx.json",
      bytes: Buffer.byteLength(params.spdxJson, "utf8"),
      sha256: sha256Hex(params.spdxJson),
    },
    {
      path: `sources/${params.sourceFilename}`,
      bytes: params.sourceBytes.byteLength,
      sha256: sha256Hex(params.sourceBytes),
    },
  ]
  if (params.sizesJson !== undefined) {
    list.push({
      path: "evidence/awk.sizes.json",
      bytes: Buffer.byteLength(params.sizesJson, "utf8"),
      sha256: sha256Hex(params.sizesJson),
    })
  }
  return list.toSorted((left, right) => left.path.localeCompare(right.path))
}

const SKIPPED_SCENE = "hair/curls"
const SKIP_EVIDENCE = { file: "hair-curls.json", sha256: "c".repeat(64) }
const FIXTURE_LIMITATION: KnownLimitation = {
  id: "equal-depth",
  reason: "Depth moves by one step.",
  profile: HARDWARE_PROFILE.M1_METAL,
  suite: "conformance",
  adapter: { vendor: "apple", architecture: "metal-3" },
}

const FIXTURE_PLANS = {
  [HARDWARE_PROFILE.PC_NVIDIA_VULKAN]: "a".repeat(64),
  [HARDWARE_PROFILE.M1_METAL]: "b".repeat(64),
} as const

/** A receipt for the released awk wasm with one test skipped for `FIXTURE_LIMITATION`. */
function limitedAwkReceipt(sourceCommit: string, wasmSha256: string): string {
  const image = "c".repeat(64)
  const native = { image, passed: false, failingPixels: 72, attributedPixels: 72 }
  const reference = { image, passed: true, failingPixels: 0, attributedPixels: 0 }
  const skipped = {
    test: SKIPPED_SCENE,
    limitation: FIXTURE_LIMITATION.id,
    image,
    native,
    reference,
    evidence: SKIP_EVIDENCE,
  }
  return JSON.stringify({
    schema: HARDWARE_RECEIPT_SCHEMA,
    family: FAMILY.AWK,
    profile: FIXTURE_LIMITATION.profile,
    sourceCommit,
    program: "awk",
    wasmSha256,
    browser: { name: "chromium", version: "140.0.0" },
    adapter: { ...FIXTURE_LIMITATION.adapter, description: "Apple M1", limits: {} },
    gl: { version: "4.6", profile: "core", checks: { framebufferComplete: true } },
    errors: { webgpu: 0, bindFailed: 0 },
    suites: [
      {
        name: "conformance",
        planned: 3,
        passed: 2,
        failed: 0,
        skipped: [skipped],
        knownFailures: [],
      },
    ],
    benchmarks: {},
    sceneInventorySha256: FIXTURE_PLANS[FIXTURE_LIMITATION.profile],
    verdict: HARDWARE_VERDICT.KNOWN_LIMITATION,
  })
}

/** Commit one file on top of `parent` with a private index, leaving the checkout untouched. */
function commitFileOnTop(scratch: string, parent: string, path: string, text: string): string {
  const source = join(scratch, "committed-file")
  writeFileSync(source, text)
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(scratch, "receipt-index"),
    GIT_AUTHOR_NAME: "Release Test",
    GIT_AUTHOR_EMAIL: "test@waffleos.dev",
    GIT_COMMITTER_NAME: "Release Test",
    GIT_COMMITTER_EMAIL: "test@waffleos.dev",
  }
  const git = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", env }).trim()
  git(["read-tree", parent])
  const blob = git(["hash-object", "-w", source])
  git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`])
  return git(["commit-tree", git(["write-tree"]), "-p", parent, "-m", "record receipt"])
}

/** Keep the objects this test commits out of the real repository. */
function isolateGitObjects(scratch: string): () => void {
  const objects = join(scratch, "git-objects")
  mkdirSync(objects)
  const shared = runGit(REPO_ROOT, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])
  process.env.GIT_OBJECT_DIRECTORY = objects
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = shared
  return () => {
    delete process.env.GIT_OBJECT_DIRECTORY
    delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  }
}

async function runAssemblyDeterminismAndTamperChecks(): Promise<void> {
  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"))
  const sdkLockSha256 = sha256Hex(lockBytes)
  const lock = readCommittedSdkLock(REPO_ROOT)
  const cacheDir = defaultSdkCacheDir(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir })
  const libcSourceArchiveBytes = await fetchLibcSource(sdk, cacheDir)
  const headCommit = runGit(REPO_ROOT, ["rev-parse", "HEAD"])

  const scratch = mkdtempSync(join(tmpdir(), "waffle-assemble-e2e-"))
  const restoreGitObjects = isolateGitObjects(scratch)
  try {
    const bundlesDir = join(scratch, "bundles")
    const awkBundleDir = join(bundlesDir, FAMILY.AWK)
    const publicDir = join(awkBundleDir, "public")
    const evidenceDir = join(awkBundleDir, "evidence")
    const sourcesDir = join(awkBundleDir, "sources")
    const browsersDir1 = join(scratch, "browsers-1")
    const browsersDir2 = join(scratch, "browsers-2")
    mkdirSync(publicDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    mkdirSync(sourcesDir, { recursive: true })
    mkdirSync(browsersDir1, { recursive: true })
    mkdirSync(browsersDir2, { recursive: true })

    const rawWasm = join(scratch, "raw-awk.wasm")
    writeFileSync(rawWasm, minimalGuest())
    await withPinnedProgramPreparation((prepare) => {
      stageProgram(rawWasm, join(publicDir, "awk.wasm"), {}, undefined, {
        prepare: prepare("awk"),
        emitReferences: false,
      })
    })
    // The release commit is HEAD plus a receipt for this wasm, as a real receipt commit would be.
    const sourceCommit = commitFileOnTop(
      scratch,
      headCommit,
      `${HARDWARE_RECEIPT_ROOT}/${FAMILY.AWK}/${HARDWARE_PROFILE.M1_METAL}.json`,
      limitedAwkReceipt(headCommit, sha256Hex(readFileSync(join(publicDir, "awk.wasm")))),
    )
    const commitTree = runGit(REPO_ROOT, ["rev-parse", "--verify", `${sourceCommit}^{tree}`])
    const awkSourceTree = runGit(REPO_ROOT, ["rev-parse", `${sourceCommit}:packages/awk`])
    writeFileSync(
      join(publicDir, "awk-NOTICES.txt"),
      sourceDirections(FAMILY.AWK, {
        repoRoot: REPO_ROOT,
        sourceCommit,
        releaseTag: "programs-v0.0.99",
      }) + wasiLibcNotices(),
    )

    const licenseMeta = FAMILY_LICENSE_METADATA.awk
    const pkgRoot = join(REPO_ROOT, "packages", FAMILY.AWK)
    for (const lic of licenseMeta.packageLicenseFiles.concat(licenseMeta.extraLicenseFiles)) {
      copyFileSync(resolve(pkgRoot, lic.sourceRelative), join(publicDir, lic.publicFilename))
    }

    const publicFileList: [string, string][] = [
      ["dist/awk.wasm", "awk.wasm"],
      ["dist/awk.wasm.gz", "awk.wasm.gz"],
      ["dist/awk.wasm.br", "awk.wasm.br"],
      ["dist/awk-program.json", "awk-program.json"],
      ["dist/THIRD_PARTY_NOTICES.txt", "awk-NOTICES.txt"],
      ...licenseMeta.packageLicenseFiles
        .concat(licenseMeta.extraLicenseFiles)
        .map((entry): [string, string] => [entry.sourceRelative, entry.publicFilename]),
    ]
    const publicFiles: FamilyBundlePublicFile[] = publicFileList.map(([logicalPath, filename]) => {
      const bytes = readFileSync(join(publicDir, filename))
      const mediaType = expectedMediaTypeForFilename(filename)
      assert.ok(mediaType, `Missing media type for ${filename}`)
      return {
        logicalPath,
        filename,
        bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        mediaType,
      }
    })
    publicFiles.sort((left, right) => left.filename.localeCompare(right.filename))

    const spdx = collectFamilySpdxClosure({
      family: FAMILY.AWK,
      packageName: FAMILY.AWK,
      packageVersion: "0.0.0",
      declaredSpdx: licenseMeta.declaredSpdx,
      packageLicensePaths: licenseMeta.packageLicenseFiles.map((entry) => entry.publicFilename),
      admittedRoot: publicDir,
      artifacts: publicFiles.map((file) => ({
        path: file.filename,
        bytes: file.bytes,
        sha256: file.sha256,
      })),
      upstreams: deriveUpstreamsFromSourceLock(REPO_ROOT, FAMILY.AWK),
    })
    const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
    writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)

    const sdkArchivesDir = join(defaultSdkCacheDir(REPO_ROOT), "archives")
    const runtimeTarballBytes = readFileSync(
      join(sdkArchivesDir, `runtime-${lock.runtime.version}-${lock.runtime.sha256}.tgz`),
    )
    const wafflifyArchiveBytes = readFileSync(
      join(sdkArchivesDir, `${lock.wafflify.sha256}-${lock.wafflify.filename}`),
    )
    const { requiredFiles, requiredTrees, requiredTrackedPrefixes } = requiredSourceInputsForFamily(
      FAMILY.AWK,
    )
    const trackedPaths = Array.from(
      new Set([
        `packages/${FAMILY.AWK}`,
        ...requiredFiles,
        ...requiredTrees,
        ...requiredTrackedPrefixes.map((prefix) =>
          prefix.endsWith("/") ? prefix.slice(0, -1) : prefix,
        ),
      ]),
    )
    const builtSource = buildCorrespondingSourceArchive({
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.99/",
      sourceCommit,
      sourceTree: commitTree,
      lock,
      runtimeTarballBytes,
      wafflifyArchiveBytes,
      libcSourceArchiveBytes,
      spdx,
      publicArtifacts: publicFiles.map((file) => ({
        path: file.filename,
        filename: file.filename,
        bytes: file.bytes,
        sha256: file.sha256,
        mediaType: file.mediaType,
      })),
      trackedPaths,
    })
    const sourceReceiptJson = `${JSON.stringify(builtSource.receipt, null, 2)}\n`
    writeFileSync(join(sourcesDir, builtSource.receipt.archiveFilename), builtSource.archiveBytes)
    writeFileSync(join(evidenceDir, "source-receipt.json"), sourceReceiptJson)

    const awkSizesJson = `${JSON.stringify({ family: FAMILY.AWK, rawBytes: 100, finalBytes: 90 })}\n`
    writeFileSync(join(evidenceDir, "awk.sizes.json"), awkSizesJson)
    const awkInputDigest = computeFamilyInputDigest(REPO_ROOT, FAMILY.AWK, sourceCommit)

    const admittedAwk = admitProgramArtifacts(publicDir, {
      family: FAMILY.AWK,
      files: publicFiles.map((file) => file.filename),
      recipeRoot: pkgRoot,
      requireCompanions: true,
      requireWasiLibcNotice: true,
    })
    const preparedReceipt = admittedAwk.programs[0]!.prepared
    const writeBundleManifest = (
      runId: string,
      runAttempt: string,
      overrides: {
        readonly qualificationMode?: FamilyBundleManifest["qualificationMode"]
        readonly inputDigest?: string | null
        readonly releaseTag?: string
        readonly spdxText?: string
        readonly receiptText?: string
        readonly sourceFilename?: string
        readonly sourceBytes?: Uint8Array
        readonly includeSizesFile?: boolean
      } = {},
    ): string => {
      const currentSpdx = overrides.spdxText ?? spdxJson
      const currentReceipt = overrides.receiptText ?? sourceReceiptJson
      const currentSourceName = overrides.sourceFilename ?? builtSource.receipt.archiveFilename
      const currentSourceBytes = overrides.sourceBytes ?? builtSource.archiveBytes
      const resolvedInputDigest =
        overrides.inputDigest === null ? undefined : (overrides.inputDigest ?? awkInputDigest)
      const manifest: FamilyBundleManifest = {
        schema: FAMILY_BUNDLE_SCHEMA,
        qualificationMode: overrides.qualificationMode ?? QUALIFICATION_MODE.FULL,
        family: FAMILY.AWK,
        sourceDirectory: "packages/awk",
        sourceCommit,
        sourceTree: awkSourceTree,
        ...(resolvedInputDigest !== undefined ? { inputDigest: resolvedInputDigest } : {}),
        releaseTag: overrides.releaseTag ?? "programs-v0.0.99",
        runId,
        runAttempt,
        waffleHostInterface: lock.runtime.waffleHostInterface,
        sdkLockSha256,
        programs: [
          {
            id: "awk",
            target: WASI_TARGETS.wasip1,
            path: "/usr/bin/awk",
            aliases: ["/bin/awk"],
            wasm: "awk.wasm",
            gzip: "awk.wasm.gz",
            brotli: "awk.wasm.br",
            copies: [],
            derivation: "awk-program.json",
            prepared: preparedReceipt,
          },
        ],
        publicFiles,
        evidenceFiles: buildAwkEvidenceFiles({
          spdxJson: currentSpdx,
          receiptJson: currentReceipt,
          sourceFilename: currentSourceName,
          sourceBytes: currentSourceBytes,
          ...(overrides.includeSizesFile === false ? {} : { sizesJson: awkSizesJson }),
        }),
        spdxSha256: sha256Hex(currentSpdx),
        gates: requiredGatesForFamily(FAMILY.AWK).map((name) => ({ name, passed: true })),
        payloads: [],
      }
      const text = `${JSON.stringify(manifest, null, 2)}\n`
      writeFileSync(join(evidenceDir, "manifest.json"), text)
      return sha256Hex(text)
    }

    const downloadReceipt1 = join(scratch, "download-receipt-1.json")
    const downloadReceipt2 = join(scratch, "download-receipt-2.json")
    const awkZipDigest1 = `sha256:${"a".repeat(64)}`
    const awkZipDigest2 = `sha256:${"b".repeat(64)}`
    writeDownloadReceiptFixture(downloadReceipt1, {
      sha: sourceCommit,
      runId: "100",
      runAttempt: "1",
      awkArtifactId: 1001,
      awkZipDigest: awkZipDigest1,
    })
    writeDownloadReceiptFixture(downloadReceipt2, {
      sha: sourceCommit,
      runId: "200",
      runAttempt: "3",
      awkArtifactId: 2001,
      awkZipDigest: awkZipDigest2,
    })

    // Run 1 (runId=100, attempt=1)
    const manifestSha1 = writeBundleManifest("100", "1")
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir1, engine, {
        sdkLockSha256,
        manifestSha256: manifestSha1,
        runId: "100",
        runAttempt: "1",
        version: "130.0.1",
        artifactId: 1001,
        artifactName: `family-awk-${sourceCommit}-100-1`,
        artifactZipDigest: awkZipDigest1,
      })
    }
    const run1 = assembleProgramRelease({
      repoRoot: REPO_ROOT,
      tag: "programs-v0.0.99",
      familiesRaw: FAMILY.AWK,
      operation: RELEASE_OPERATIONS.dryRun,
      bundlesDir,
      browsersDir: browsersDir1,
      downloadReceiptPath: downloadReceipt1,
      outDir: join(scratch, "out-1"),
      expectedRunId: "100",
      expectedRunAttempt: "1",
      expectedSourceCommit: sourceCommit,
      expectedSdkLockSha256: sdkLockSha256,
      expectedReleaseTag: "programs-v0.0.99",
      skipTagCheckoutCheck: true,
      sourceCommitOverride: sourceCommit,
    })

    // Run 2 (different runId=200, attempt=3, different browser version -> MUST emit byte-identical catalog!)
    const manifestSha2 = writeBundleManifest("200", "3")
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: manifestSha2,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    const limitedRequirement = {
      profiles: [HARDWARE_PROFILE.M1_METAL],
      glChecks: ["framebufferComplete"],
      suites: ["conformance"],
      knownLimitations: [FIXTURE_LIMITATION],
    }
    const limitedOptions = {
      repoRoot: REPO_ROOT,
      tag: "programs-v0.0.99",
      familiesRaw: FAMILY.AWK,
      operation: RELEASE_OPERATIONS.dryRun,
      bundlesDir,
      browsersDir: browsersDir2,
      downloadReceiptPath: downloadReceipt2,
      outDir: join(scratch, "out-2"),
      expectedRunId: "200",
      expectedRunAttempt: "3",
      expectedSourceCommit: sourceCommit,
      expectedSdkLockSha256: sdkLockSha256,
      expectedReleaseTag: "programs-v0.0.99",
      skipTagCheckoutCheck: true,
      sourceCommitOverride: sourceCommit,
    }
    // The receipt names its scene plan, so assembly accepts it only under the policy for that plan.
    assert.throws(
      () =>
        assembleProgramRelease({
          ...limitedOptions,
          hardwareRequirement: () => limitedRequirement,
        }),
      /was not scored on the full scene plan in the hardware policy/,
    )
    const run2 = assembleProgramRelease({
      ...limitedOptions,
      hardwareRequirement: () => ({ ...limitedRequirement, sceneInventorySha256: FIXTURE_PLANS }),
    })
    expect(run1.catalogSha256).toBe(run2.catalogSha256)
    expect(run1.knownLimitations).toEqual([])
    const skips = [
      {
        family: FAMILY.AWK,
        profile: HARDWARE_PROFILE.M1_METAL,
        suite: "conformance",
        limitation: FIXTURE_LIMITATION.id,
        reason: FIXTURE_LIMITATION.reason,
        skippedCount: 1,
        skippedTests: [{ test: SKIPPED_SCENE, evidence: SKIP_EVIDENCE }],
        knownFailures: [],
      },
    ]
    expect(run2.knownLimitations).toEqual(skips)
    const assemblyReceipt = readFileSync(join(scratch, "out-2", "assembly-receipt.json"), "utf8")
    expect(JSON.parse(assemblyReceipt).knownLimitations).toEqual(skips)
    expect(run1.sourceCommit).toBe(sourceCommit)
    expect(run1.kernelCommit).toBe(lock.runtime.kernelCommit)
    expect(run1.sourceCommit).not.toBe(run1.kernelCommit)
    const catalog1 = readFileSync(join(run1.assetsDir, releaseFiles.catalog), "utf8")
    const manifest1 = readFileSync(join(run1.assetsDir, releaseFiles.manifest), "utf8")
    expect(manifest1).toBe(catalog1)
    const expectedSums = computeReleaseSums(JSON.parse(catalog1))
    expect(readFileSync(join(run1.assetsDir, releaseFiles.sums), "utf8")).toBe(expectedSums.sums)
    expect(readFileSync(join(run1.assetsDir, releaseFiles.sourceSums), "utf8")).toBe(
      expectedSums.sourceSums,
    )

    const awkEntry = JSON.parse(catalog1).families[0]
    expect(JSON.parse(catalog1).schema).toBe("waffle-program-release/6")
    expect([awkEntry.payloads, awkEntry.requires]).toEqual([[], []])

    // A required hardware profile without a committed receipt blocks assembly.
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-hardware"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          expectedSourceCommit: sourceCommit,
          expectedSdkLockSha256: sdkLockSha256,
          expectedReleaseTag: "programs-v0.0.99",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
          hardwareRequirement: () => ({
            profiles: [HARDWARE_PROFILE.PC_NVIDIA_VULKAN],
            glChecks: ["framebufferComplete"],
            suites: ["conformance"],
          }),
        }),
      /awk: missing hardware receipt for required profile "pc-nvidia-vulkan"/,
    )

    // Subset refusal on publish operation.
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.publish,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-sub"),
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /Live publication requires all 17 canonical families/,
    )

    // A bundle names its release in its notices, so another release can't take it.
    const otherTagSha = writeBundleManifest("200", "3", { releaseTag: "programs-v0.0.98" })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: otherTagSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-other-tag"),
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /awk was built for release programs-v0\.0\.98, not programs-v0\.0\.99/,
    )

    // Staged cache restore bundle must be rejected for cold release assembly.
    const stagedRestoreSha = writeBundleManifest("200", "3", {
      qualificationMode: QUALIFICATION_MODE.STAGED_CACHE_RESTORE,
    })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: stagedRestoreSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-staged-restore"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /must be built cold/,
    )
    writeBundleManifest("200", "3")
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: manifestSha2,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }

    // Omitting required family consumer probe evidence in a browser receipt must fail closed.
    writeBrowserReceiptFixture(browsersDir2, "webkit", {
      sdkLockSha256,
      manifestSha256: manifestSha2,
      runId: "200",
      runAttempt: "3",
      version: "131.0.9",
      artifactId: 2001,
      artifactName: `family-awk-${sourceCommit}-200-3`,
      artifactZipDigest: awkZipDigest2,
      consumerQualification: [],
    })
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-missing-consumer-probe"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /missing required probes: awk\/smoke/,
    )

    // Wrong completedCases in browser receipt must fail closed.
    writeBrowserReceiptFixture(browsersDir2, "webkit", {
      sdkLockSha256,
      manifestSha256: manifestSha2,
      runId: "200",
      runAttempt: "3",
      version: "131.0.9",
      artifactId: 2001,
      artifactName: `family-awk-${sourceCommit}-200-3`,
      artifactZipDigest: awkZipDigest2,
      completedCases: ["awk:smoke"],
    })
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-bad-cases"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /completedCases disagree/,
    )

    // Missing browser receipt (e.g. webkit deleted) must fail closed.
    rmSync(join(browsersDir2, "browser-webkit.json"))
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-missing-browser"),
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /Missing browser qualification receipt for webkit/,
    )

    // Restoring webkit with wrong manifestSha256 (swapped receipt) must fail closed.
    writeBrowserReceiptFixture(browsersDir2, "webkit", {
      sdkLockSha256,
      manifestSha256: manifestSha1, // stale manifest from run 100!
      runId: "200",
      runAttempt: "3",
      version: "131.0.9",
      artifactId: 2001,
      artifactName: `family-awk-${sourceCommit}-200-3`,
      artifactZipDigest: awkZipDigest2,
    })
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-swapped-browser"),
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /manifestSha256 mismatch/,
    )

    // Internally consistent source archive missing deps/runtime-*.tgz must fail closed AS DATA!
    const parsedSource = readDeterministicTarGzEntries(
      builtSource.archiveBytes,
      builtSource.receipt.archiveFilename,
      false,
    )
    const strippedEntries: {
      readonly path: string
      readonly bytes: Buffer
      readonly mode: number
    }[] = []
    const strippedManifest = JSON.parse(
      parsedSource.files.get("CORRESPONDING-SOURCE-MANIFEST.json")!.toString("utf8"),
    ) as {
      files: { path: string; bytes: number; sha256: string }[]
    }
    const runtimeDepPath = `deps/runtime-${lock.runtime.version}.tgz`
    strippedManifest.files = strippedManifest.files.filter((entry) => entry.path !== runtimeDepPath)
    const strippedManifestBytes = Buffer.from(`${JSON.stringify(strippedManifest, null, 2)}\n`)
    strippedEntries.push({
      path: "CORRESPONDING-SOURCE-MANIFEST.json",
      bytes: strippedManifestBytes,
      mode: 0o644,
    })
    for (const [entryPath, payload] of parsedSource.files) {
      if (entryPath === "CORRESPONDING-SOURCE-MANIFEST.json" || entryPath === runtimeDepPath) {
        continue
      }
      strippedEntries.push({ path: entryPath, bytes: payload, mode: 0o644 })
    }
    const missingDepArchive = createDeterministicTarGz(strippedEntries)
    const missingDepSha = sha256Hex(missingDepArchive)
    const missingDepFilename = `awk-source-${missingDepSha}.tar.gz`
    const missingDepReceiptJson = `${JSON.stringify(
      {
        ...builtSource.receipt,
        archiveFilename: missingDepFilename,
        archiveBytes: missingDepArchive.byteLength,
        archiveSha256: missingDepSha,
        manifestSha256: sha256Hex(strippedManifestBytes),
        includedPaths: strippedManifest.files.map((entry) => entry.path),
      },
      null,
      2,
    )}\n`
    rmSync(join(sourcesDir, builtSource.receipt.archiveFilename))
    writeFileSync(join(sourcesDir, missingDepFilename), missingDepArchive)
    writeFileSync(join(evidenceDir, "source-receipt.json"), missingDepReceiptJson)
    const missingDepManifestSha = writeBundleManifest("200", "3", {
      receiptText: missingDepReceiptJson,
      sourceFilename: missingDepFilename,
      sourceBytes: missingDepArchive,
    })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: missingDepManifestSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-missing-dep"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /Archive missing locked runtime tarball/,
    )

    // Build an internally consistent bundle + source archive with a conflicting copyleft component!
    rmSync(join(sourcesDir, missingDepFilename))
    const poisonedSpdx = {
      ...spdx,
      components: spdx.components.map((component, idx) =>
        idx === 0 ? { ...component, declaredSpdx: "GPL-3.0-only" } : component,
      ),
    }
    const poisonedSpdxJson = `${JSON.stringify(poisonedSpdx, null, 2)}\n`
    const poisonedSource = buildCorrespondingSourceArchive({
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.99/",
      sourceCommit,
      sourceTree: commitTree,
      lock,
      runtimeTarballBytes,
      wafflifyArchiveBytes,
      libcSourceArchiveBytes,
      spdx: poisonedSpdx,
      publicArtifacts: publicFiles.map((file) => ({
        path: file.filename,
        filename: file.filename,
        bytes: file.bytes,
        sha256: file.sha256,
        mediaType: file.mediaType,
      })),
      trackedPaths,
    })
    const poisonedSourceReceiptJson = `${JSON.stringify(poisonedSource.receipt, null, 2)}\n`
    writeFileSync(
      join(sourcesDir, poisonedSource.receipt.archiveFilename),
      poisonedSource.archiveBytes,
    )
    writeFileSync(join(evidenceDir, "source-receipt.json"), poisonedSourceReceiptJson)
    writeFileSync(join(evidenceDir, "spdx.json"), poisonedSpdxJson)
    const poisonedManifestSha = writeBundleManifest("200", "3", {
      spdxText: poisonedSpdxJson,
      receiptText: poisonedSourceReceiptJson,
      sourceFilename: poisonedSource.receipt.archiveFilename,
      sourceBytes: poisonedSource.archiveBytes,
    })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: poisonedManifestSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-bad-spdx"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /no permitted SPDX branch/,
    )

    // Rebuilt archive + matching receipts with malformed empty licenseTexts: [{}] must fail closed!
    rmSync(join(sourcesDir, poisonedSource.receipt.archiveFilename))
    const malformedRefSpdx = {
      ...spdx,
      components: spdx.components.map((component, idx) =>
        idx === 0
          ? { ...component, licenseTexts: [{} as unknown as { path: string; sha256: string }] }
          : component,
      ),
    }
    const malformedRefSpdxJson = `${JSON.stringify(malformedRefSpdx, null, 2)}\n`
    const malformedRefSource = buildCorrespondingSourceArchive({
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.99/",
      sourceCommit,
      sourceTree: commitTree,
      lock,
      runtimeTarballBytes,
      wafflifyArchiveBytes,
      libcSourceArchiveBytes,
      spdx: malformedRefSpdx,
      publicArtifacts: publicFiles.map((file) => ({
        path: file.filename,
        filename: file.filename,
        bytes: file.bytes,
        sha256: file.sha256,
        mediaType: file.mediaType,
      })),
      trackedPaths,
    })
    const malformedRefReceiptJson = `${JSON.stringify(malformedRefSource.receipt, null, 2)}\n`
    writeFileSync(
      join(sourcesDir, malformedRefSource.receipt.archiveFilename),
      malformedRefSource.archiveBytes,
    )
    writeFileSync(join(evidenceDir, "source-receipt.json"), malformedRefReceiptJson)
    writeFileSync(join(evidenceDir, "spdx.json"), malformedRefSpdxJson)
    const malformedManifestSha = writeBundleManifest("200", "3", {
      spdxText: malformedRefSpdxJson,
      receiptText: malformedRefReceiptJson,
      sourceFilename: malformedRefSource.receipt.archiveFilename,
      sourceBytes: malformedRefSource.archiveBytes,
    })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: malformedManifestSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-malformed-lic-ref"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /must be a non-empty string/,
    )

    // Omitting required per-family evidence (awk.sizes.json) even with refreshed manifest hashes must fail closed!
    rmSync(join(sourcesDir, malformedRefSource.receipt.archiveFilename))
    writeFileSync(join(sourcesDir, builtSource.receipt.archiveFilename), builtSource.archiveBytes)
    writeFileSync(join(evidenceDir, "source-receipt.json"), sourceReceiptJson)
    writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)
    rmSync(join(evidenceDir, "awk.sizes.json"))
    const omittedSizesManifestSha = writeBundleManifest("200", "3", { includeSizesFile: false })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: omittedSizesManifestSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-omitted-sizes"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /omits required evidence file: evidence\/awk\.sizes\.json/,
    )

    // Restore awk.sizes.json, then verify missing and mismatched inputDigest fail closed!
    writeFileSync(join(evidenceDir, "awk.sizes.json"), awkSizesJson)
    const missingInputDigestSha = writeBundleManifest("200", "3", { inputDigest: null })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: missingInputDigestSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-missing-input-digest"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /missing required manifest\.inputDigest/,
    )

    const wrongInputDigestSha = writeBundleManifest("200", "3", { inputDigest: "0".repeat(64) })
    for (const engine of BROWSER_ENGINES) {
      writeBrowserReceiptFixture(browsersDir2, engine, {
        sdkLockSha256,
        manifestSha256: wrongInputDigestSha,
        runId: "200",
        runAttempt: "3",
        version: "131.0.9",
        artifactId: 2001,
        artifactName: `family-awk-${sourceCommit}-200-3`,
        artifactZipDigest: awkZipDigest2,
      })
    }
    assert.throws(
      () =>
        assembleProgramRelease({
          repoRoot: REPO_ROOT,
          tag: "programs-v0.0.99",
          familiesRaw: FAMILY.AWK,
          operation: RELEASE_OPERATIONS.dryRun,
          bundlesDir,
          browsersDir: browsersDir2,
          downloadReceiptPath: downloadReceipt2,
          outDir: join(scratch, "out-wrong-input-digest"),
          expectedRunId: "200",
          expectedRunAttempt: "3",
          skipTagCheckoutCheck: true,
          sourceCommitOverride: sourceCommit,
        }),
      /inputDigest disagrees with tagged build inputs/,
    )
  } finally {
    restoreGitObjects()
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe("program-release preflight, artifact selection, and deterministic assembly", () => {
  test("parses tags and enforces full-set selection for live publish", () => {
    expect(parseReleaseTagVersion("programs-v0.0.32")).toBe("0.0.32")
    assert.throws(() => parseReleaseTagVersion("v0.0.32"), /Invalid release tag/)
    expect(parseReleaseFamiliesSelection("all", true)).toHaveLength(17)
    // Preflight emits expanded canonical CSV; live publish MUST accept all 17 canonical families!
    expect(parseReleaseFamiliesSelection(CANONICAL_FAMILIES.join(","), true)).toEqual(
      Array.from(CANONICAL_FAMILIES),
    )
    expect(parseReleaseFamiliesSelection("sed,awk", false)).toEqual([FAMILY.AWK, FAMILY.SED])
    assert.throws(
      () => parseReleaseFamiliesSelection("awk", true),
      /Live publication requires all 17 canonical families/,
    )
    assert.throws(
      () => parseReleaseFamiliesSelection(CANONICAL_FAMILIES.slice(0, 14).join(","), true),
      /Live publication requires all 17 canonical families/,
    )
    assert.throws(() => parseReleaseFamiliesSelection("awk,awk", false), /Duplicate family/)
    expect(PAIR_QUALIFICATION_SCHEMA).toBe("waffle-pair-qualification/1")
  })

  test(
    "verifies annotated tags on main, clean trees, and workflow parity",
    runGitTagPreflightChecks,
  )
  test(
    "verifies kernel relay tag and non-draft release asset independently of recipes commit",
    runKernelRelayIdentityChecks,
  )
  test(
    "selects exact run-attempt release artifacts and rejects mixed or extra artifacts",
    runAttemptArtifactSelectionChecks,
  )
  test("enforces pair qualification receipt bindings for dual and single-half selections", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-receipt-check-"))
    try {
      const receiptPath = join(scratch, "pair-qualification.json")
      const coreDir = join(scratch, "coreutils")
      const findDir = join(scratch, "findutils")
      mkdirSync(join(coreDir, "evidence", "pair-evidence"), { recursive: true })
      mkdirSync(join(findDir, "evidence", "pair-evidence"), { recursive: true })
      const echoBytes = Buffer.from("echo-raw-guest")
      const xargsBytes = Buffer.from("xargs-raw-guest")
      const echoSha = sha256Hex(echoBytes)
      const xargsSha = sha256Hex(xargsBytes)
      writeFileSync(join(coreDir, "evidence", "pair-evidence", "echo.wasm"), echoBytes)
      writeFileSync(
        join(coreDir, "evidence", "pair-evidence", "receipt.json"),
        JSON.stringify({ echoGuest: { bytes: echoBytes.byteLength, sha256: echoSha } }),
      )
      writeFileSync(join(findDir, "evidence", "pair-evidence", "xargs.wasm"), xargsBytes)
      writeFileSync(
        join(findDir, "evidence", "pair-evidence", "receipt.json"),
        JSON.stringify({ guest: { bytes: xargsBytes.byteLength, sha256: xargsSha } }),
      )

      const coreSha = "1".repeat(64)
      const findSha = "2".repeat(64)
      const lockSha = "3".repeat(64)
      const commitSha = "a".repeat(40)
      const baseReceipt = {
        schema: PAIR_QUALIFICATION_SCHEMA,
        sourceCommit: commitSha,
        runId: "55",
        runAttempt: "1",
        missingPeer: PAIR_PEERS.none,
        sdkLockSha256: lockSha,
        coreutilsBundleManifestSha256: coreSha,
        findutilsBundleManifestSha256: findSha,
        echoGuestSha256: echoSha,
        xargsGuestSha256: xargsSha,
        passed: true,
      }
      const fakeBundles = new Map([
        [
          FAMILY.COREUTILS,
          { bundleDir: coreDir, manifest: { family: FAMILY.COREUTILS }, manifestSha256: coreSha },
        ],
        [
          FAMILY.FINDUTILS,
          { bundleDir: findDir, manifest: { family: FAMILY.FINDUTILS }, manifestSha256: findSha },
        ],
      ]) as unknown as Parameters<typeof verifyPairQualificationReceipt>[1]

      writeFileSync(receiptPath, JSON.stringify(baseReceipt))
      verifyPairQualificationReceipt(receiptPath, fakeBundles, commitSha, lockSha, "55", "1")

      writeFileSync(
        receiptPath,
        JSON.stringify({ ...baseReceipt, echoGuestSha256: "f".repeat(64) }),
      )
      assert.throws(
        () => verifyPairQualificationReceipt(receiptPath, fakeBundles, commitSha, lockSha),
        /echo\.wasm sha256 disagrees/,
      )

      writeFileSync(
        receiptPath,
        JSON.stringify({ ...baseReceipt, missingPeer: PAIR_PEERS.findutils }),
      )
      assert.throws(
        () => verifyPairQualificationReceipt(receiptPath, fakeBundles, commitSha, lockSha),
        /must verify both bundles/,
      )

      writeFileSync(receiptPath, JSON.stringify({ ...baseReceipt, passed: false }))
      assert.throws(
        () => verifyPairQualificationReceipt(receiptPath, fakeBundles, commitSha, lockSha),
        /did not pass/,
      )

      writeFileSync(
        receiptPath,
        JSON.stringify({ ...baseReceipt, coreutilsBundleManifestSha256: "9".repeat(64) }),
      )
      assert.throws(
        () => verifyPairQualificationReceipt(receiptPath, fakeBundles, commitSha, lockSha),
        /coreutils manifestSha256 mismatch/,
      )
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
  test("round-trips multi-family consumer probe entries and rejects omitted or malformed entries", () => {
    const subset: readonly CanonicalFamily[] = [FAMILY.AWK, FAMILY.GREP, FAMILY.SED]
    const serializedSubset = JSON.stringify(
      subset.map((family) => makeFamilyConsumerReceipt(family)),
    )
    const verifiedSubset = verifyConsumerQualificationEntries(
      JSON.parse(serializedSubset),
      "chromium",
      subset,
    )
    expect(verifiedSubset.map((entry) => entry.family)).toEqual(Array.from(subset))
    expect(verifiedSubset.map((entry) => entry.programId)).toEqual(["awk", "grep", "sed"])

    // All 13 canonical families round-trip cleanly in canonical order.
    const serializedAll = JSON.stringify(
      CANONICAL_FAMILIES.map((family) => makeFamilyConsumerReceipt(family)),
    )
    const verifiedAll = verifyConsumerQualificationEntries(
      JSON.parse(serializedAll),
      "firefox",
      CANONICAL_FAMILIES,
    )
    expect(verifiedAll.map((entry) => entry.family)).toEqual(Array.from(CANONICAL_FAMILIES))

    // Omitting either shell's consumer probe fails full-release qualification.
    for (const omittedShell of [FAMILY.DASH, FAMILY.BASH] as const) {
      const missingShell = CANONICAL_FAMILIES.filter((family) => family !== omittedShell).map(
        (family) => makeFamilyConsumerReceipt(family),
      )
      assert.throws(
        () => verifyConsumerQualificationEntries(missingShell, "chromium", CANONICAL_FAMILIES),
        new RegExp(`missing required probes: ${omittedShell}/smoke`),
      )
    }

    // Omitting a required family's consumer probe fails release qualification.
    const omittedSed = [
      makeFamilyConsumerReceipt(FAMILY.AWK),
      makeFamilyConsumerReceipt(FAMILY.GREP),
    ]
    assert.throws(
      () => verifyConsumerQualificationEntries(omittedSed, "webkit", subset),
      /missing required probes: sed\/smoke/,
    )

    // Legacy single-object `{ raw, gzip }` format without per-family entries is rejected.
    const legacySingle = {
      raw: makeFamilyConsumerReceipt(FAMILY.AWK).raw,
      gzip: makeFamilyConsumerReceipt(FAMILY.AWK).gzip,
    }
    assert.throws(
      () => verifyConsumerQualificationEntries(legacySingle, "chromium", [FAMILY.AWK]),
      /must be an array of per-probe entries/,
    )

    // Duplicate family entry, unexpected unselected family, wrong programId, and failed probes fail closed.
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK), makeFamilyConsumerReceipt(FAMILY.AWK)],
          "chromium",
          [FAMILY.AWK],
        ),
      /duplicate probe "awk\/smoke"/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK), makeFamilyConsumerReceipt(FAMILY.SED)],
          "chromium",
          [FAMILY.AWK],
        ),
      /unexpected probes: sed\/smoke/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { programId: "sed" })],
          "chromium",
          [FAMILY.AWK],
        ),
      /programId "sed" !== expected "awk"/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { failureRejected: false })],
          "chromium",
          [FAMILY.AWK],
        ),
      /corrupt probe failed/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { httpErrorRejectedAsIntegrity: true })],
          "chromium",
          [FAMILY.AWK],
        ),
      /accepted HTTP error as integrity failure/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { disposed: false })],
          "chromium",
          [FAMILY.AWK],
        ),
      /did not dispose cleanly/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { fetchedUrls: [] })],
          "chromium",
          [FAMILY.AWK],
        ),
      /fetchedUrls must be a non-empty array/,
    )

    // Substituting another family's artifact URLs (e.g. AWK's raw/gzip URLs inside Git's probe) fails closed.
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.GIT_WASI, {
              rawFetchedUrls: ["http://127.0.0.1/assets/awk.wasm"],
            }),
          ],
          "chromium",
          [FAMILY.GIT_WASI],
        ),
      /does not match expected artifact "git\.wasm"/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.GIT_WASI, {
              gzipFetchedUrls: ["http://127.0.0.1/assets/awk.wasm.gz"],
            }),
          ],
          "firefox",
          [FAMILY.GIT_WASI],
        ),
      /does not match expected artifact "git\.wasm\.gz"/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.GIT_WASI, {
              rawFetchedUrls: ["http://127.0.0.1/assets/git.wasm.gz"],
            }),
          ],
          "webkit",
          [FAMILY.GIT_WASI],
        ),
      /does not match expected artifact "git\.wasm"/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.GIT_WASI, {
              rawFetchedUrls: ["http://127.0.0.1/assets/notgit.wasm"],
            }),
          ],
          "chromium",
          [FAMILY.GIT_WASI],
        ),
      /does not match expected artifact "git\.wasm"/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.GIT_WASI, {
              rawFetchedUrls: ["git.wasm"],
            }),
          ],
          "chromium",
          [FAMILY.GIT_WASI],
        ),
      /invalid fetched URL/,
    )
  })
  test("verifies per-engine run and refuse expectations from the family qualification policy", () => {
    const glFloor = refuseExpectation(REFUSAL_REASON.GL_FLOOR, 3, "GL 4.3 required")
    const awkSmoke = QUALIFICATION_POLICY_BY_FAMILY[FAMILY.AWK].probes[0]!
    const policy: QualificationPolicyTable = {
      ...QUALIFICATION_POLICY_BY_FAMILY,
      [FAMILY.AWK]: {
        probes: [
          awkSmoke,
          {
            ...awkSmoke,
            name: "gui",
            expect: { chromium: glFloor, firefox: glFloor, webkit: RUN_EXPECTATION },
          },
        ],
        hardware: NO_HARDWARE_REQUIREMENT,
      },
    }
    const refusal = { probe: "gui", expectation: glFloor, status: 3 } as const
    const both = [
      makeFamilyConsumerReceipt(FAMILY.AWK),
      makeFamilyConsumerReceipt(FAMILY.AWK, refusal),
    ]
    const verified = verifyConsumerQualificationEntries(both, "chromium", [FAMILY.AWK], policy)
    expect(verified.map((entry) => [entry.probe, entry.raw.expectation.outcome])).toEqual([
      ["smoke", PROBE_OUTCOME.RUN],
      ["gui", PROBE_OUTCOME.REFUSE],
    ])

    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK)],
          "chromium",
          [FAMILY.AWK],
          policy,
        ),
      /missing required probes: awk\/gui/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK), makeFamilyConsumerReceipt(FAMILY.AWK, refusal)],
          "webkit",
          [FAMILY.AWK],
          policy,
        ),
      /recorded expectation disagrees with the webkit qualification policy/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.AWK),
            makeFamilyConsumerReceipt(FAMILY.AWK, { ...refusal, status: 0 }),
          ],
          "chromium",
          [FAMILY.AWK],
          policy,
        ),
      /refuse probe \(gl-floor\) exited 0, expected 3/,
    )
    // A crash or runtime error recorded under a refuse expectation is never a refusal.
    for (const crash of [
      { ...refusal, exitKind: "signaled", status: -1 },
      { ...refusal, exitKind: RUN_THREW_EXIT_KIND, status: -1 },
      { ...refusal, status: 1 },
    ]) {
      assert.throws(
        () =>
          verifyConsumerQualificationEntries(
            [makeFamilyConsumerReceipt(FAMILY.AWK), makeFamilyConsumerReceipt(FAMILY.AWK, crash)],
            "chromium",
            [FAMILY.AWK],
            policy,
          ),
        /did not exit normally|exited 1, expected 3/,
      )
    }
    // A policy whose refusal any stderr would satisfy is rejected before receipts are read.
    const vague = { ...glFloor, stderrContains: "" }
    const vaguePolicy: QualificationPolicyTable = {
      ...policy,
      [FAMILY.AWK]: {
        probes: [
          awkSmoke,
          {
            ...awkSmoke,
            name: "gui",
            expect: { chromium: vague, firefox: vague, webkit: RUN_EXPECTATION },
          },
        ],
        hardware: NO_HARDWARE_REQUIREMENT,
      },
    }
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.AWK),
            makeFamilyConsumerReceipt(FAMILY.AWK, { ...refusal, expectation: vague }),
          ],
          "chromium",
          [FAMILY.AWK],
          vaguePolicy,
        ),
      /non-empty stderr marker/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [
            makeFamilyConsumerReceipt(FAMILY.AWK),
            makeFamilyConsumerReceipt(FAMILY.AWK, {
              ...refusal,
              expectation: refuseExpectation(REFUSAL_REASON.MEMORY_ADMISSION, 3, "GL 4.3 required"),
            }),
          ],
          "firefox",
          [FAMILY.AWK],
          policy,
        ),
      /recorded expectation disagrees with the firefox qualification policy/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { status: 2 })],
          "chromium",
          [FAMILY.AWK],
        ),
      /run probe exited with 2/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { expectation: glFloor, status: 3 })],
          "chromium",
          [FAMILY.AWK],
        ),
      /recorded expectation disagrees with the chromium qualification policy/,
    )
    assert.throws(
      () =>
        verifyConsumerQualificationEntries(
          [makeFamilyConsumerReceipt(FAMILY.AWK, { probe: "gui" })],
          "chromium",
          [FAMILY.AWK],
        ),
      /has no "gui" probe/,
    )
  })
  test(
    "assembles deterministic catalogs across distinct runs and rejects subsets, missing/swapped browser receipts, and forged sources",
    runAssemblyDeterminismAndTamperChecks,
  )
})
