/**
 * Stage 1 (`preflight`) validator for `.github/workflows/program-release.yml`.
 *
 * Validates dispatch inputs as data, verifies clean annotated tag ancestry on `origin/main`,
 * checks workflow/action/lock/publisher identity against `GITHUB_WORKFLOW_SHA`, verifies the
 * two distinct commit identities (peeled recipes tag `sourceCommit` vs kernel `runtime.kernelCommit`
 * across npm tarball `gitHead`, installed transformer stamp, and peeled kernel relay tag + non-draft
 * GitHub release asset), and freezes the release matrix outputs.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  FAMILY,
  type CanonicalFamily,
} from "../tools/release-schema.ts"
import { readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import {
  deriveWafflifyReleaseUrl,
  expectedRelayReleaseTag,
  type WaffleSdkLock,
} from "../tools/sdk-lock.ts"
import {
  defaultSdkCacheDir,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "../tools/wafflify-cli.ts"
import { PAIR_PEERS, type MissingPairPeer } from "./ci-plan.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const KERNEL_REPO = "waffle-computer/kernel"
const RELEASE_TAG_PATTERN = /^programs-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/
const HEX_40 = /^[0-9a-f]{40}$/
const ALL_FAMILIES_TOKEN = "all"

const WORKFLOW_PARITY_PATHS = [
  ".github/workflows/program-release.yml",
  ".github/actions",
  "package.json",
  "bun.lock",
  "Cargo.toml",
  "Cargo.lock",
  "waffle-sdk.lock.json",
  "scripts",
  "tools",
] as const

export interface ReleasePreflightInputs {
  readonly tag: string
  readonly familiesRaw: string
  readonly publish: boolean
  readonly repoRoot?: string
  readonly workflowSha?: string
  readonly workflowRef?: string
  readonly requireHeadAtTag?: boolean
  readonly githubOutputPath?: string
  readonly planOutputPath?: string
  readonly verifyRemoteKernel?: boolean
  readonly verifySdk?: (repoRoot: string, lock: WaffleSdkLock) => Promise<void>
  readonly fetchImpl?: typeof fetch
  readonly githubToken?: string
}

export interface FrozenReleasePlan {
  readonly schema: "waffle-release-preflight/1"
  readonly tag: string
  readonly version: string
  readonly publish: boolean
  readonly sourceCommit: string
  readonly kernelCommit: string
  readonly sdkLockSha256: string
  readonly runtimeVersion: string
  readonly waffleHostInterface: number
  readonly families: readonly CanonicalFamily[]
  readonly hasPairQualify: boolean
  readonly missingPairPeer: MissingPairPeer
  readonly familySourceTrees: Readonly<Record<string, string>>
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function parseReleaseTagVersion(tag: string): string {
  const match = RELEASE_TAG_PATTERN.exec(tag)
  assert.ok(match, `Invalid release tag "${tag}": expected annotated tag programs-vX.Y.Z`)
  return match[1]!
}

export function parseReleaseFamiliesSelection(
  raw: string,
  publish: boolean,
): readonly CanonicalFamily[] {
  const trimmed = raw.trim()
  assert.ok(trimmed.length > 0, "Release families selection must be non-empty")
  if (trimmed === ALL_FAMILIES_TOKEN) return Array.from(CANONICAL_FAMILIES)
  const seen = new Set<string>()
  const parsed: CanonicalFamily[] = []
  for (const part of trimmed.split(",")) {
    const entry = part.trim()
    if (entry.length === 0) continue
    assert.ok(
      (CANONICAL_FAMILIES as readonly string[]).includes(entry),
      `Unknown canonical family in release selection: "${entry}"`,
    )
    assert.ok(!seen.has(entry), `Duplicate family in release selection: "${entry}"`)
    seen.add(entry)
    parsed.push(entry as CanonicalFamily)
  }
  assert.ok(parsed.length > 0, "At least one canonical family must be selected")
  const normalized = CANONICAL_FAMILIES.filter((family) => seen.has(family))
  if (publish) {
    assert.equal(
      normalized.length,
      CANONICAL_FAMILIES.length,
      `Live publication requires all ${CANONICAL_FAMILIES.length} canonical families (got ${normalized.length})`,
    )
  }
  return normalized
}

function runGit(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", Array.from(args), { cwd: repoRoot, encoding: "utf8" }).trim()
}

function assertCommitAncestorOf(
  repoRoot: string,
  commit: string,
  targetRef: string,
  label: string,
): void {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, targetRef], {
      cwd: repoRoot,
      stdio: "pipe",
    })
  } catch {
    throw new Error(`${label} (${commit}) is not reachable from ${targetRef}`)
  }
}

export function verifyCleanAnnotatedTagCheckout(
  repoRoot: string,
  tag: string,
  options: {
    readonly mainRef?: string
    readonly workflowSha?: string
    readonly workflowRef?: string
    readonly requireHeadAtTag?: boolean
  } = {},
): { readonly sourceCommit: string; readonly version: string } {
  const version = parseReleaseTagVersion(tag)
  const status = runGit(repoRoot, ["status", "--porcelain"])
  assert.equal(status, "", `Refusing dirty checkout for release preflight:\n${status}`)

  const tagRef = `refs/tags/${tag}`
  const objectType = runGit(repoRoot, ["cat-file", "-t", tagRef])
  assert.equal(objectType, "tag", `Release tag ${tag} must be an annotated tag (got ${objectType})`)

  const headCommit = runGit(repoRoot, ["rev-parse", "HEAD"])
  const peeledCommit = runGit(repoRoot, ["rev-parse", `${tagRef}^{commit}`])
  assert.ok(HEX_40.test(headCommit), `Invalid HEAD commit: ${headCommit}`)
  assert.ok(HEX_40.test(peeledCommit), `Invalid peeled tag commit: ${peeledCommit}`)

  const mainRef = options.mainRef ?? "origin/main"
  assertCommitAncestorOf(repoRoot, peeledCommit, mainRef, `Release tag ${tag}`)

  if (options.workflowRef !== undefined) {
    assert.equal(
      options.workflowRef,
      "refs/heads/main",
      `Release workflow must be dispatched from refs/heads/main (got ${options.workflowRef})`,
    )
  }

  const requireHeadAtTag = options.requireHeadAtTag ?? true
  if (requireHeadAtTag) {
    assert.equal(
      headCommit,
      peeledCommit,
      `Checked-out HEAD ${headCommit} does not equal peeled tag ${tag} (${peeledCommit})`,
    )
  } else {
    assert.ok(
      options.workflowSha && HEX_40.test(options.workflowSha),
      "Dispatch checkout verification requires a 40-hex workflowSha",
    )
    assert.equal(
      headCommit,
      options.workflowSha,
      `Checked-out HEAD ${headCommit} does not equal dispatch workflowSha ${options.workflowSha}`,
    )
  }

  if (options.workflowSha) {
    assert.ok(HEX_40.test(options.workflowSha), `Invalid workflowSha: ${options.workflowSha}`)
    assertCommitAncestorOf(repoRoot, options.workflowSha, mainRef, "Dispatch workflow commit")
    const diff = runGit(
      repoRoot,
      ["diff", "--name-only", options.workflowSha, peeledCommit, "--"].concat(
        WORKFLOW_PARITY_PATHS,
      ),
    )
    assert.equal(
      diff,
      "",
      `Release tag ${tag} differs from dispatch workflow commit ${options.workflowSha} in protected release files:\n${diff}`,
    )
  }
  return { sourceCommit: peeledCommit, version }
}

interface GitHubReleaseAsset {
  readonly name: string
  readonly size: number
  readonly state?: string
  readonly digest?: string | null
  readonly browser_download_url: string
}

interface GitHubReleasePayload {
  readonly draft: boolean
  readonly prerelease?: boolean
  readonly tag_name: string
  readonly target_commitish?: string
  readonly assets: readonly GitHubReleaseAsset[]
}

function githubApiHeaders(token?: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

function assertMatchesReleaseAssetUrl(
  actualRaw: string,
  expectedRaw: string,
  assetName: string,
): void {
  const actual = new URL(actualRaw)
  const expected = new URL(expectedRaw)
  assert.equal(
    actual.origin,
    expected.origin,
    `Kernel release asset ${assetName} URL ${actualRaw} !== expected ${expectedRaw}`,
  )
  assert.equal(
    actual.search,
    "",
    `Kernel release asset ${assetName} URL ${actualRaw} must not include query parameters`,
  )
  assert.equal(
    actual.hash,
    "",
    `Kernel release asset ${assetName} URL ${actualRaw} must not include a fragment`,
  )
  const actualDecoded = decodeURIComponent(actual.pathname)
  const expectedDecoded = decodeURIComponent(expected.pathname)
  assert.ok(
    !actual.pathname.includes("//") && !actualDecoded.includes(".."),
    `Kernel release asset ${assetName} URL ${actualRaw} contains non-canonical path`,
  )
  assert.equal(
    actualDecoded,
    expectedDecoded,
    `Kernel release asset ${assetName} URL ${actualRaw} !== expected ${expectedRaw}`,
  )
}

/**
 * Verify that the pinned kernel relay tag resolves to `lock.runtime.kernelCommit` and that the
 * non-draft GitHub release contains the unique matching wafflify archive asset.
 * Never compares `lock.runtime.kernelCommit` to the recipes `sourceCommit`.
 */
export async function verifyKernelRelayReleaseIdentity(
  lock: WaffleSdkLock,
  options: { readonly fetchImpl?: typeof fetch; readonly token?: string } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch
  const headers = githubApiHeaders(options.token)
  const expectedTag = expectedRelayReleaseTag(lock.runtime.version)
  assert.equal(lock.wafflify.tag, expectedTag, "wafflify.tag disagrees with runtime.version")

  const refUrl = `https://api.github.com/repos/${KERNEL_REPO}/git/ref/tags/${encodeURIComponent(lock.wafflify.tag)}`
  const refResponse = await fetchImpl(refUrl, { headers })
  assert.ok(
    refResponse.ok,
    `Failed to resolve kernel relay tag ${lock.wafflify.tag}: HTTP ${refResponse.status}`,
  )
  const refData = (await refResponse.json()) as {
    readonly object?: { readonly type?: string; readonly sha?: string }
  }
  let peeledKernelSha = refData.object?.sha ?? ""
  if (refData.object?.type === "tag") {
    const tagObjUrl = `https://api.github.com/repos/${KERNEL_REPO}/git/tags/${peeledKernelSha}`
    const tagObjResponse = await fetchImpl(tagObjUrl, { headers })
    assert.ok(
      tagObjResponse.ok,
      `Failed to peel annotated kernel tag ${lock.wafflify.tag}: HTTP ${tagObjResponse.status}`,
    )
    const tagObj = (await tagObjResponse.json()) as {
      readonly object?: { readonly sha?: string }
    }
    peeledKernelSha = tagObj.object?.sha ?? ""
  }
  assert.equal(
    peeledKernelSha,
    lock.runtime.kernelCommit,
    `Peeled kernel relay tag ${lock.wafflify.tag} (${peeledKernelSha}) !== locked runtime.kernelCommit (${lock.runtime.kernelCommit})`,
  )

  const releaseUrl = `https://api.github.com/repos/${KERNEL_REPO}/releases/tags/${encodeURIComponent(lock.wafflify.tag)}`
  const releaseResponse = await fetchImpl(releaseUrl, { headers })
  assert.ok(
    releaseResponse.ok,
    `Failed to fetch kernel release ${lock.wafflify.tag}: HTTP ${releaseResponse.status}`,
  )
  const release = (await releaseResponse.json()) as GitHubReleasePayload
  assert.equal(release.draft, false, `Kernel release ${lock.wafflify.tag} must not be a draft`)
  assert.equal(release.tag_name, lock.wafflify.tag, "Kernel release tag_name mismatch")

  const matchingAssets = release.assets.filter((asset) => asset.name === lock.wafflify.filename)
  assert.equal(
    matchingAssets.length,
    1,
    `Kernel release ${lock.wafflify.tag} must contain exactly 1 ${lock.wafflify.filename} asset, found ${matchingAssets.length}`,
  )
  const asset = matchingAssets[0]!
  assert.equal(
    asset.state,
    "uploaded",
    `Kernel release asset ${asset.name} state "${String(asset.state)}" must be "uploaded"`,
  )
  const expectedDownloadUrl = deriveWafflifyReleaseUrl(lock.wafflify.tag, lock.wafflify.filename)
  assertMatchesReleaseAssetUrl(asset.browser_download_url, expectedDownloadUrl, asset.name)
  assert.equal(
    asset.size,
    lock.wafflify.bytes,
    `Kernel release asset ${asset.name} size ${asset.size} !== locked ${lock.wafflify.bytes}`,
  )
  if (typeof asset.digest === "string" && asset.digest.trim().length > 0) {
    assert.equal(
      asset.digest,
      `sha256:${lock.wafflify.sha256}`,
      `Kernel release asset ${asset.name} digest ${asset.digest} !== locked sha256:${lock.wafflify.sha256}`,
    )
    return
  }
  const downloadHeaders: Record<string, string> = options.token
    ? { Authorization: `Bearer ${options.token}` }
    : {}
  const assetResponse = await fetchImpl(asset.browser_download_url, {
    headers: downloadHeaders,
    redirect: "follow",
  })
  assert.ok(
    assetResponse.ok,
    `Failed to verify remote wafflify asset ${asset.browser_download_url} when digest metadata was absent: HTTP ${assetResponse.status}`,
  )
  const remoteBytes = new Uint8Array(await assetResponse.arrayBuffer())
  assert.equal(
    remoteBytes.byteLength,
    lock.wafflify.bytes,
    `Remote wafflify asset ${asset.name} byte length ${remoteBytes.byteLength} !== locked ${lock.wafflify.bytes}`,
  )
  assert.equal(
    sha256Hex(remoteBytes),
    lock.wafflify.sha256,
    `Remote wafflify asset ${asset.name} sha256 !== locked ${lock.wafflify.sha256}`,
  )
}

export function resolvePairQualificationMode(families: readonly CanonicalFamily[]): {
  readonly hasPairQualify: boolean
  readonly missingPairPeer: MissingPairPeer
} {
  const hasCoreutils = families.includes(FAMILY.COREUTILS)
  const hasFindutils = families.includes(FAMILY.FINDUTILS)
  if (hasCoreutils && hasFindutils) {
    return { hasPairQualify: true, missingPairPeer: PAIR_PEERS.none }
  }
  if (hasCoreutils) {
    return { hasPairQualify: true, missingPairPeer: PAIR_PEERS.findutils }
  }
  if (hasFindutils) {
    return { hasPairQualify: true, missingPairPeer: PAIR_PEERS.coreutils }
  }
  return { hasPairQualify: false, missingPairPeer: PAIR_PEERS.none }
}

export function formatPreflightGithubOutputs(plan: FrozenReleasePlan): string {
  const lines = [
    `tag=${plan.tag}`,
    `version=${plan.version}`,
    `publish=${String(plan.publish)}`,
    `source_commit=${plan.sourceCommit}`,
    `kernel_commit=${plan.kernelCommit}`,
    `sdk_lock_sha256=${plan.sdkLockSha256}`,
    `families=${JSON.stringify({ family: plan.families })}`,
    `families_csv=${plan.families.join(",")}`,
    `has_pair_qualify=${String(plan.hasPairQualify)}`,
    `missing_pair_peer=${plan.missingPairPeer}`,
    `browser=${JSON.stringify({ engine: Array.from(BROWSER_ENGINES) })}`,
  ]
  return `${lines.join("\n")}\n`
}

export async function runReleasePreflight(
  inputs: ReleasePreflightInputs,
): Promise<FrozenReleasePlan> {
  const repoRoot = resolve(inputs.repoRoot ?? REPO_ROOT)
  const families = parseReleaseFamiliesSelection(inputs.familiesRaw, inputs.publish)
  const { sourceCommit, version } = verifyCleanAnnotatedTagCheckout(repoRoot, inputs.tag, {
    workflowSha: inputs.workflowSha,
    workflowRef: inputs.workflowRef,
    requireHeadAtTag: inputs.requireHeadAtTag,
  })

  const lockBytes = readFileSync(join(repoRoot, "waffle-sdk.lock.json"))
  const sdkLockSha256 = sha256Hex(lockBytes)
  const lock = readCommittedSdkLock(repoRoot)

  if (inputs.verifySdk) {
    await inputs.verifySdk(repoRoot, lock)
  } else {
    const cacheDir = defaultSdkCacheDir(repoRoot)
    const sdk = await verifyAndLoadInstalledSdk(repoRoot, lock, { cacheDir })
    const resolvedCli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir })
    resolvedCli.dispose()
  }

  if (inputs.verifyRemoteKernel ?? true) {
    await verifyKernelRelayReleaseIdentity(lock, {
      fetchImpl: inputs.fetchImpl,
      token: inputs.githubToken,
    })
  }

  const familySourceTrees: Record<string, string> = {}
  for (const family of families) {
    familySourceTrees[family] = runGit(repoRoot, [
      "rev-parse",
      `${sourceCommit}:packages/${family}`,
    ])
  }

  const { hasPairQualify, missingPairPeer } = resolvePairQualificationMode(families)
  const plan: FrozenReleasePlan = {
    schema: "waffle-release-preflight/1",
    tag: inputs.tag,
    version,
    publish: inputs.publish,
    sourceCommit,
    kernelCommit: lock.runtime.kernelCommit,
    sdkLockSha256,
    runtimeVersion: lock.runtime.version,
    waffleHostInterface: lock.runtime.waffleHostInterface,
    families,
    hasPairQualify,
    missingPairPeer,
    familySourceTrees,
  }

  if (inputs.planOutputPath) {
    const outPath = resolve(inputs.planOutputPath)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(plan, null, 2)}\n`)
  }
  if (inputs.githubOutputPath) {
    appendFileSync(inputs.githubOutputPath, formatPreflightGithubOutputs(plan))
  }
  return plan
}

function parsePreflightCliArgs(argv: readonly string[]): ReleasePreflightInputs {
  let tag: string | undefined
  let familiesRaw = ALL_FAMILIES_TOKEN
  let publish = false
  let workflowSha = process.env.GITHUB_WORKFLOW_SHA
  let workflowRef: string | undefined
  let requireHeadAtTag = true
  let githubOutputPath: string | undefined
  let planOutputPath: string | undefined
  let verifyRemoteKernel = true

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--tag") tag = argv[++i]
    else if (arg === "--families") familiesRaw = argv[++i] ?? ""
    else if (arg === "--publish") publish = (argv[++i] ?? "false") === "true"
    else if (arg === "--workflow-sha") workflowSha = argv[++i]
    else if (arg === "--workflow-ref") workflowRef = argv[++i]
    else if (arg === "--require-dispatch-checkout") requireHeadAtTag = false
    else if (arg === "--github-output") githubOutputPath = argv[++i]
    else if (arg === "--output") planOutputPath = argv[++i]
    else if (arg === "--skip-remote-kernel-check") verifyRemoteKernel = false
    else throw new Error(`Unknown argument: ${arg}`)
  }
  assert.ok(tag, "Missing --tag programs-vX.Y.Z")
  return {
    tag,
    familiesRaw,
    publish,
    workflowSha,
    workflowRef,
    requireHeadAtTag,
    githubOutputPath,
    planOutputPath,
    verifyRemoteKernel,
    githubToken: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  const args = parsePreflightCliArgs(process.argv.slice(2))
  const plan = await runReleasePreflight(args)
  console.log(JSON.stringify(plan, null, 2))
}
