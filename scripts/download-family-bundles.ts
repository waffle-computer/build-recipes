import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { CANONICAL_FAMILIES, type CanonicalFamily } from "../tools/release-schema.ts"

export interface GitHubArtifact {
  readonly id: number
  readonly name: string
  readonly expired: boolean
  readonly archive_download_url: string
}

interface ArtifactsResponse {
  readonly total_count: number
  readonly artifacts: readonly GitHubArtifact[]
}

export interface DownloadCliArgs {
  readonly repo: string
  readonly runId: string
  readonly runAttempt: string
  readonly sha: string
  readonly families: readonly CanonicalFamily[]
  readonly destDir: string
}

export function familyArtifactName(
  family: CanonicalFamily,
  sha: string,
  runId: string,
  runAttempt: string,
): string {
  return `family-${family}-${sha}-${runId}-${runAttempt}`
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DownloadCliArgs {
  let repo = env.GITHUB_REPOSITORY
  let runId = env.GITHUB_RUN_ID
  let runAttempt = env.GITHUB_RUN_ATTEMPT
  let sha = env.GITHUB_SHA
  let familiesRaw: string | undefined
  let destDir: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--repo") repo = argv[++i]
    else if (arg === "--run-id") runId = argv[++i]
    else if (arg === "--run-attempt") runAttempt = argv[++i]
    else if (arg === "--sha") sha = argv[++i]
    else if (arg === "--families") familiesRaw = argv[++i]
    else if (arg === "--dest") destDir = argv[++i]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  assert.ok(repo && /^[^/]+\/[^/]+$/.test(repo), `Invalid --repo: ${String(repo)}`)
  assert.ok(runId && /^\d+$/.test(runId), `Invalid --run-id: ${String(runId)}`)
  assert.ok(runAttempt && /^\d+$/.test(runAttempt), `Invalid --run-attempt: ${String(runAttempt)}`)
  assert.ok(sha && /^[0-9a-f]{40}$/.test(sha), `Invalid --sha: ${String(sha)}`)
  assert.ok(familiesRaw, "Missing --families")
  assert.ok(destDir, "Missing --dest")
  const seen = new Set<string>()
  const families = familiesRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      assert.ok(
        (CANONICAL_FAMILIES as readonly string[]).includes(entry),
        `Unknown canonical family: ${entry}`,
      )
      assert.ok(!seen.has(entry), `Duplicate family in --families: ${entry}`)
      seen.add(entry)
      return entry as CanonicalFamily
    })
  assert.ok(families.length > 0, "At least one family is required")
  return { repo, runId, runAttempt, sha, families, destDir: resolve(destDir) }
}

export function selectAttemptFamilyArtifacts(
  allArtifacts: readonly GitHubArtifact[],
  selection: Pick<DownloadCliArgs, "families" | "sha" | "runId" | "runAttempt">,
): readonly { readonly family: CanonicalFamily; readonly artifact: GitHubArtifact }[] {
  const expectedByName = new Map<string, CanonicalFamily>()
  for (const family of selection.families) {
    expectedByName.set(
      familyArtifactName(family, selection.sha, selection.runId, selection.runAttempt),
      family,
    )
  }

  const attemptSuffix = `-${selection.runId}-${selection.runAttempt}`
  const familyArtifacts = allArtifacts.filter((artifact) => artifact.name.startsWith("family-"))
  const unexpectedSameAttempt = familyArtifacts.filter(
    (artifact) => artifact.name.endsWith(attemptSuffix) && !expectedByName.has(artifact.name),
  )
  if (unexpectedSameAttempt.length > 0) {
    throw new Error(
      `Found unexpected family artifacts for run ${selection.runId} attempt ${selection.runAttempt}: ` +
        unexpectedSameAttempt.map((artifact) => artifact.name).join(", "),
    )
  }

  const selected: { readonly family: CanonicalFamily; readonly artifact: GitHubArtifact }[] = []
  for (const [canonicalName, family] of expectedByName) {
    const matches = familyArtifacts.filter((artifact) => artifact.name === canonicalName)
    assert.equal(
      matches.length,
      1,
      `Expected exactly 1 artifact named "${canonicalName}", found ${matches.length}. ` +
        "Partial 'Re-run failed jobs' mixes run_attempt identities; re-run all jobs or trigger a fresh workflow run.",
    )
    const artifact = matches[0]!
    assert.equal(artifact.expired, false, `Artifact "${canonicalName}" is expired`)
    selected.push({ family, artifact })
  }
  return selected
}

async function listAllRunArtifacts(
  repo: string,
  runId: string,
  token: string,
): Promise<GitHubArtifact[]> {
  const results: GitHubArtifact[] = []
  for (let page = 1; page <= 100; page += 1) {
    const url = `https://api.github.com/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    })
    assert.ok(response.ok, `GitHub artifacts API failed (${response.status}): ${url}`)
    const payload = (await response.json()) as ArtifactsResponse
    results.push(...payload.artifacts)
    if (results.length >= payload.total_count || payload.artifacts.length === 0) return results
  }
  throw new Error(`Exceeded 100 pages enumerating artifacts for ${repo} run ${runId}`)
}

function assertArchiveMembersSafe(zipPath: string): void {
  const listed = execFileSync("unzip", ["-Z1", zipPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  const entries = listed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  assert.ok(entries.length > 0, `Artifact archive ${zipPath} is empty`)
  for (const entry of entries) {
    assert.ok(!entry.startsWith("/"), `Archive entry must be relative: ${entry}`)
    assert.ok(!entry.includes("\\"), `Archive entry contains backslash: ${entry}`)
    const segments = entry.split("/")
    assert.ok(!segments.includes(".."), `Archive entry traverses parent directory: ${entry}`)
  }
}

function assertExtractedTreeContainsNoSymlinks(rootDir: string): void {
  const stack = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current)) {
      const fullPath = join(current, entry)
      const stat = lstatSync(fullPath)
      assert.ok(!stat.isSymbolicLink(), `Extracted artifact contains symlink: ${fullPath}`)
      if (stat.isDirectory()) stack.push(fullPath)
    }
  }
}

async function downloadAndExtractArtifact(
  artifact: GitHubArtifact,
  token: string,
  targetDir: string,
): Promise<void> {
  const response = await fetch(artifact.archive_download_url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  })
  assert.ok(
    response.ok,
    `Failed to download artifact ${artifact.name} (${artifact.id}): HTTP ${response.status}`,
  )
  const zipPath = `${targetDir}.zip`
  const bytes = new Uint8Array(await response.arrayBuffer())
  await Bun.write(zipPath, bytes)
  try {
    assertArchiveMembersSafe(zipPath)
    rmSync(targetDir, { recursive: true, force: true })
    mkdirSync(targetDir, { recursive: true })
    execFileSync("unzip", ["-q", "-o", zipPath, "-d", targetDir], { stdio: "pipe" })
    assertExtractedTreeContainsNoSymlinks(targetDir)
  } finally {
    rmSync(zipPath, { force: true })
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  assert.ok(token, "GITHUB_TOKEN with actions:read is required to enumerate run artifacts")

  const allArtifacts = await listAllRunArtifacts(args.repo, args.runId, token)
  const selected = selectAttemptFamilyArtifacts(allArtifacts, args)

  mkdirSync(args.destDir, { recursive: true })
  for (const { family, artifact } of selected) {
    await downloadAndExtractArtifact(artifact, token, join(args.destDir, family))
  }
  console.log(
    JSON.stringify({
      downloadedFamilies: Array.from(args.families),
      runId: args.runId,
      runAttempt: args.runAttempt,
      destDir: args.destDir,
    }),
  )
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await main()
}
