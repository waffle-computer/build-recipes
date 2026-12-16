import { execFileSync } from "node:child_process"
import { appendFileSync, realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import {
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  GUEST_CRATES,
  type BrowserEngine,
  type CanonicalFamily,
  type GuestCrate,
} from "../tools/release-schema.ts"
import { HARDWARE_RECEIPT_ROOT } from "./hardware-qualification-receipt.ts"

export const ONBOARDED_FAMILIES: readonly CanonicalFamily[] = CANONICAL_FAMILIES
export const ONBOARDED_GUEST_CRATES: readonly GuestCrate[] = GUEST_CRATES

export const CI_EVENTS = {
  pullRequest: "pull_request",
  push: "push",
  workflowDispatch: "workflow_dispatch",
} as const

export const PAIR_PEERS = {
  none: "none",
  coreutils: "coreutils",
  findutils: "findutils",
} as const

export type MissingPairPeer = (typeof PAIR_PEERS)[keyof typeof PAIR_PEERS]

export const SELECTION_REASONS = {
  fullEvent: "full-event",
  incompleteDiff: "incomplete-diff",
  sharedInput: "shared-input",
  unknownPath: "unknown-path",
  docsOnly: "docs-only",
  scopedFamilies: "scoped-families",
  scopedWebGpuSdk: "scoped-webgpu-sdk",
  scopedWink: "scoped-wink",
} as const

export type SelectionReason = (typeof SELECTION_REASONS)[keyof typeof SELECTION_REASONS]

export const CI_CONCURRENCY_BUDGET = {
  accountHostedSlotLimit: 20,
  ciFamilyMaxParallel: 6,
  ciGuestMaxParallel: 2,
  ciToolsJobs: 1,
  ciWebGpuSdkJobs: 1,
  ciBrowserJobs: 3,
  ciPairJobs: 1,
  ciPeakSlots: 9,
  ciTotalJobsFull: 25,
  releasePeakSlots: 11,
  releaseTotalJobsFull: 22,
} as const

const DOCS_ONLY_FILES = new Set(["README.md", "AGENTS.md", "LICENSE"])
const NON_BUILD_PREFIXES = ["docs/", `${HARDWARE_RECEIPT_ROOT}/`] as const
const SHARED_ROOT_FILES = new Set([
  ".gitignore",
  "Cargo.lock",
  "Cargo.toml",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "rust-toolchain.toml",
  "standards.json",
  "tsconfig.json",
  "waffle-sdk.lock.json",
])
const SHARED_PREFIXES = ["tools/", "scripts/", ".github/"] as const
/* Inputs of the GPU stack job besides Wink: the WebGPU SDK and libepoxy over Wink. */
const GPU_STACK_PREFIXES = ["packages/webgpu-sdk/", "packages/epoxy-wink/"] as const
const WINK_PREFIX = "packages/wink/"
const GUEST_CRATE_PREFIXES = GUEST_CRATES.map((crate) => `packages/${crate}/`)
const CANONICAL_FAMILY_SET: ReadonlySet<string> = new Set(CANONICAL_FAMILIES)
const PAIR_FAMILIES = new Set<string>([PAIR_PEERS.coreutils, PAIR_PEERS.findutils])
const SINGLE_PATH_STATUS_PATTERN = /^[AMDTUXB]$/
const DUAL_PATH_STATUS_PATTERN = /^[RC](?:100|0?\d{1,2})$/

export type CiPlanInput = {
  readonly eventName: string
  readonly changedFiles: readonly string[] | null
  readonly onboardedFamilies?: readonly CanonicalFamily[]
  readonly onboardedGuestCrates?: readonly GuestCrate[]
}

export type CiPlanResult = {
  readonly families: { readonly family: readonly CanonicalFamily[] }
  readonly rust_guests: { readonly guest: readonly GuestCrate[] }
  readonly tools: { readonly suite: readonly ["tools"] | readonly [] }
  readonly browser: { readonly engine: readonly BrowserEngine[] }
  readonly has_families: boolean
  readonly has_rust_guests: boolean
  readonly has_tools: boolean
  readonly has_webgpu_sdk: boolean
  /** Compile packages/wink's Waffle backend and run its host ASan/UBSan unit tests. */
  readonly has_wink: boolean
  readonly has_browser: boolean
  readonly has_pair_qualify: boolean
  readonly missing_pair_peer: MissingPairPeer
  readonly selection_reason: SelectionReason
}

function normalizePath(rawPath: string): string {
  const normalized = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath
  if (normalized.length === 0 || normalized.startsWith("/") || normalized.includes("\0")) {
    throw new Error(`Invalid changed file path: "${rawPath}"`)
  }
  return normalized
}

/** Docs and committed hardware receipts change no build input; only tools checks rerun. */
function isDocsOnlyPath(filePath: string): boolean {
  return (
    DOCS_ONLY_FILES.has(filePath) ||
    NON_BUILD_PREFIXES.some((prefix) => filePath.startsWith(prefix))
  )
}

function isSharedInputPath(filePath: string): boolean {
  if (SHARED_ROOT_FILES.has(filePath)) return true
  for (const prefix of SHARED_PREFIXES) {
    if (filePath.startsWith(prefix)) return true
  }
  for (const prefix of GUEST_CRATE_PREFIXES) {
    if (filePath.startsWith(prefix)) return true
  }
  return false
}

function familyFromPath(filePath: string): CanonicalFamily | null {
  if (!filePath.startsWith("packages/")) return null
  const rest = filePath.slice("packages/".length)
  const slash = rest.indexOf("/")
  const dir = slash === -1 ? rest : rest.slice(0, slash)
  return CANONICAL_FAMILY_SET.has(dir) ? (dir as CanonicalFamily) : null
}

function filterCanonicalFamilies(
  requested: ReadonlySet<CanonicalFamily>,
  onboarded: readonly CanonicalFamily[],
): CanonicalFamily[] {
  const onboardedSet = new Set<CanonicalFamily>(onboarded)
  return CANONICAL_FAMILIES.filter((family) => requested.has(family) && onboardedSet.has(family))
}

function filterGuestCrates(selected: boolean, onboarded: readonly GuestCrate[]): GuestCrate[] {
  if (!selected) return []
  const onboardedSet = new Set<GuestCrate>(onboarded)
  return GUEST_CRATES.filter((crate) => onboardedSet.has(crate))
}

function computePairSelection(
  selectedFamilies: readonly CanonicalFamily[],
  onboarded: readonly CanonicalFamily[],
): { readonly hasPair: boolean; readonly missingPeer: MissingPairPeer } {
  const onboardedSet = new Set<CanonicalFamily>(onboarded)
  if (!onboardedSet.has(PAIR_PEERS.coreutils) || !onboardedSet.has(PAIR_PEERS.findutils)) {
    return { hasPair: false, missingPeer: PAIR_PEERS.none }
  }
  const hasCoreutils = selectedFamilies.includes(PAIR_PEERS.coreutils)
  const hasFindutils = selectedFamilies.includes(PAIR_PEERS.findutils)
  if (hasCoreutils && hasFindutils) {
    return { hasPair: true, missingPeer: PAIR_PEERS.none }
  }
  if (hasCoreutils) return { hasPair: true, missingPeer: PAIR_PEERS.findutils }
  if (hasFindutils) return { hasPair: true, missingPeer: PAIR_PEERS.coreutils }
  return { hasPair: false, missingPeer: PAIR_PEERS.none }
}

type PlanSelection = {
  readonly families: readonly CanonicalFamily[]
  readonly guests: boolean
  readonly tools: boolean
  readonly webGpuSdk: boolean
  readonly wink: boolean
  readonly reason: SelectionReason
}

function buildPlan(
  selection: PlanSelection,
  onboardedFamilies: readonly CanonicalFamily[],
  onboardedGuestCrates: readonly GuestCrate[],
): CiPlanResult {
  const selectedFamilies = selection.families
  const guests = filterGuestCrates(selection.guests, onboardedGuestCrates)
  const browsers = selectedFamilies.length > 0 ? [...BROWSER_ENGINES] : []
  const pair = computePairSelection(selectedFamilies, onboardedFamilies)
  return {
    families: { family: selectedFamilies },
    rust_guests: { guest: guests },
    tools: { suite: selection.tools ? ["tools"] : [] },
    browser: { engine: browsers },
    has_families: selectedFamilies.length > 0,
    has_rust_guests: guests.length > 0,
    has_tools: selection.tools,
    has_webgpu_sdk: selection.webGpuSdk,
    has_wink: selection.wink,
    has_browser: browsers.length > 0,
    has_pair_qualify: pair.hasPair,
    missing_pair_peer: pair.missingPeer,
    selection_reason: selection.reason,
  }
}

function scopedReason(
  selectedFamilies: readonly CanonicalFamily[],
  matchedWebGpuSdk: boolean,
  matchedWink: boolean,
): SelectionReason {
  if (selectedFamilies.length > 0) return SELECTION_REASONS.scopedFamilies
  if (matchedWebGpuSdk) return SELECTION_REASONS.scopedWebGpuSdk
  if (matchedWink) return SELECTION_REASONS.scopedWink
  return SELECTION_REASONS.scopedFamilies
}

export function planCiMatrix(input: CiPlanInput): CiPlanResult {
  const onboardedFamilies = input.onboardedFamilies ?? ONBOARDED_FAMILIES
  const onboardedGuestCrates = input.onboardedGuestCrates ?? ONBOARDED_GUEST_CRATES
  const allFamilies = new Set<CanonicalFamily>(CANONICAL_FAMILIES)
  const fullSelection = (reason: SelectionReason): PlanSelection => ({
    families: filterCanonicalFamilies(allFamilies, onboardedFamilies),
    guests: true,
    tools: true,
    webGpuSdk: true,
    wink: true,
    reason,
  })

  if (input.eventName !== CI_EVENTS.pullRequest) {
    return buildPlan(
      fullSelection(SELECTION_REASONS.fullEvent),
      onboardedFamilies,
      onboardedGuestCrates,
    )
  }

  if (input.changedFiles === null || input.changedFiles.length === 0) {
    return buildPlan(
      fullSelection(SELECTION_REASONS.incompleteDiff),
      onboardedFamilies,
      onboardedGuestCrates,
    )
  }

  const matchedFamilies = new Set<CanonicalFamily>()
  let matchedWebGpuSdk = false
  let matchedWink = false
  let allDocsOnly = true

  for (const rawPath of input.changedFiles) {
    const filePath = normalizePath(rawPath)
    if (isDocsOnlyPath(filePath)) continue
    allDocsOnly = false
    if (isSharedInputPath(filePath)) {
      return buildPlan(
        fullSelection(SELECTION_REASONS.sharedInput),
        onboardedFamilies,
        onboardedGuestCrates,
      )
    }
    if (GPU_STACK_PREFIXES.some((prefix) => filePath.startsWith(prefix))) {
      matchedWebGpuSdk = true
      continue
    }
    if (filePath.startsWith(WINK_PREFIX)) {
      matchedWink = true
      continue
    }
    const family = familyFromPath(filePath)
    if (family === null) {
      return buildPlan(
        fullSelection(SELECTION_REASONS.unknownPath),
        onboardedFamilies,
        onboardedGuestCrates,
      )
    }
    matchedFamilies.add(family)
  }

  if (allDocsOnly) {
    return buildPlan(
      {
        families: [],
        guests: false,
        tools: true,
        webGpuSdk: false,
        wink: false,
        reason: SELECTION_REASONS.docsOnly,
      },
      onboardedFamilies,
      onboardedGuestCrates,
    )
  }

  const selectedFamilies = filterCanonicalFamilies(matchedFamilies, onboardedFamilies)
  const needsGuests = selectedFamilies.some((family) => PAIR_FAMILIES.has(family))
  return buildPlan(
    {
      families: selectedFamilies,
      guests: needsGuests,
      tools: true,
      /* The GPU stack job builds Wink and tests libepoxy over it, so a Wink change runs it. */
      webGpuSdk: matchedWebGpuSdk || matchedWink,
      /* wink_waffle.c compiles against the WebGPU SDK headers. */
      wink: matchedWink || matchedWebGpuSdk,
      reason: scopedReason(selectedFamilies, matchedWebGpuSdk, matchedWink),
    },
    onboardedFamilies,
    onboardedGuestCrates,
  )
}

function readDualPathEntry(
  parts: readonly string[],
  index: number,
  status: string,
): readonly [string, string] {
  const oldPath = parts[index + 1]
  const newPath = parts[index + 2]
  if (!oldPath || !newPath) {
    throw new Error(`Incomplete rename/copy entry in git diff: "${status}"`)
  }
  return [oldPath, newPath]
}

export function parseGitNameStatusZ(raw: Buffer): string[] {
  if (raw.length === 0) return []
  if (raw[raw.length - 1] !== 0) {
    throw new Error("Truncated git diff --name-status -z output (missing trailing NUL)")
  }
  const parts = raw
    .subarray(0, raw.length - 1)
    .toString("utf8")
    .split("\0")
  const files: string[] = []
  let index = 0
  while (index < parts.length) {
    const status = parts[index]
    if (!status) throw new Error(`Empty status token in git diff at field ${index}`)
    if (DUAL_PATH_STATUS_PATTERN.test(status)) {
      const [oldPath, newPath] = readDualPathEntry(parts, index, status)
      files.push(oldPath, newPath)
      index += 3
      continue
    }
    if (!SINGLE_PATH_STATUS_PATTERN.test(status)) {
      throw new Error(`Unsupported git diff status token: "${status}"`)
    }
    const changedPath = parts[index + 1]
    if (!changedPath) throw new Error(`Incomplete diff entry in git diff: "${status}"`)
    files.push(changedPath)
    index += 2
  }
  return files
}

function readPullRequestChangedFiles(
  baseSha: string | undefined,
  headSha: string | undefined,
): string[] | null {
  if (!baseSha || !headSha) return null
  try {
    const output = execFileSync("git", ["diff", "--name-status", "-z", `${baseSha}...${headSha}`], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    return parseGitNameStatusZ(output)
  } catch {
    return null
  }
}

export function formatGithubOutputs(plan: CiPlanResult): string {
  const lines = [
    `families=${JSON.stringify(plan.families)}`,
    `families_csv=${plan.families.family.join(",")}`,
    `rust_guests=${JSON.stringify(plan.rust_guests)}`,
    `tools=${JSON.stringify(plan.tools)}`,
    `browser=${JSON.stringify(plan.browser)}`,
    `has_families=${String(plan.has_families)}`,
    `has_rust_guests=${String(plan.has_rust_guests)}`,
    `has_tools=${String(plan.has_tools)}`,
    `has_webgpu_sdk=${String(plan.has_webgpu_sdk)}`,
    `has_wink=${String(plan.has_wink)}`,
    `has_browser=${String(plan.has_browser)}`,
    `has_pair_qualify=${String(plan.has_pair_qualify)}`,
    `missing_pair_peer=${plan.missing_pair_peer}`,
    `selection_reason=${plan.selection_reason}`,
  ]
  return `${lines.join("\n")}\n`
}

function runCli(argv: readonly string[]): void {
  const outputFlagIndex = argv.indexOf("--github-output")
  const githubOutputPath = outputFlagIndex === -1 ? undefined : argv[outputFlagIndex + 1]
  const eventName = process.env.CI_EVENT_NAME ?? CI_EVENTS.workflowDispatch
  const changedFiles =
    eventName === CI_EVENTS.pullRequest
      ? readPullRequestChangedFiles(process.env.CI_BASE_SHA, process.env.CI_HEAD_SHA)
      : null
  const plan = planCiMatrix({ eventName, changedFiles })
  if (githubOutputPath) {
    appendFileSync(githubOutputPath, formatGithubOutputs(plan), "utf8")
    return
  }
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  runCli(process.argv.slice(2))
}
