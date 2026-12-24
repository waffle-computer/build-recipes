import { execFileSync } from "node:child_process"
import { appendFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  BROWSER_ENGINES,
  CANONICAL_FAMILIES,
  expandRequiredProviderFamilies,
  FAMILY_PAYLOAD_REQUIRES,
  GUEST_CRATES,
  type BrowserEngine,
  type CanonicalFamily,
  type GuestCrate,
  type KnownFamily,
  type ReleasePayloadRequirement,
} from "../tools/release-schema.ts"
import { HARDWARE_RECEIPT_ROOT } from "./hardware-qualification-receipt.ts"
import {
  FAMILY_STATIC_LIBRARIES,
  STATIC_LIBRARY_GROUPS,
  STATIC_LIBS_PACKAGE_DIR,
  isStaticLibrary,
  readStaticLibraryLock,
  staticLibraryClosure,
  type StaticLibrary,
  type StaticLibraryGroup,
  type StaticLibraryLock,
} from "../tools/static-libraries.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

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
  scopedStaticLibs: "scoped-static-libs",
  scopedBlender: "scoped-blender",
} as const

export type SelectionReason = (typeof SELECTION_REASONS)[keyof typeof SELECTION_REASONS]

export const CI_CONCURRENCY_BUDGET = {
  accountHostedSlotLimit: 60,
  ciFamilyMaxParallel: 6,
  ciGuestMaxParallel: 2,
  ciToolsJobs: 1,
  ciWebGpuSdkJobs: 1,
  ciStaticLibsMaxParallel: 3,
  ciBrowserJobs: 3,
  ciPairJobs: 1,
  ciBlenderJobs: 1,
  ciPeakSlots: 12,
  ciTotalJobsFull: 32,
  releasePeakSlots: 11,
  releaseTotalJobsFull: 23,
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
const BLENDER_PREFIX = "packages/blender/"
const STATIC_LIBS_PREFIX = `${STATIC_LIBS_PACKAGE_DIR}/`
const STATIC_LIBS_LIBRARY_PREFIX = `${STATIC_LIBS_PREFIX}libraries/`
const ALL_STATIC_LIBRARY_GROUPS = Object.keys(STATIC_LIBRARY_GROUPS) as StaticLibraryGroup[]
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
  readonly staticLibraryLock?: StaticLibraryLock
  readonly requiresByFamily?: Readonly<
    Partial<Record<KnownFamily, readonly ReleasePayloadRequirement[]>>
  >
}

export type CiPlanResult = {
  readonly families: { readonly family: readonly CanonicalFamily[] }
  readonly rust_guests: { readonly guest: readonly GuestCrate[] }
  readonly tools: { readonly suite: readonly ["tools"] | readonly [] }
  readonly browser: { readonly engine: readonly BrowserEngine[] }
  readonly static_libs: { readonly group: readonly StaticLibraryGroup[] }
  readonly has_families: boolean
  readonly has_rust_guests: boolean
  readonly has_tools: boolean
  readonly has_webgpu_sdk: boolean
  /** Compile packages/wink's Waffle backend and run its host ASan/UBSan unit tests. */
  readonly has_wink: boolean
  /** Check the Blender source pin and license closure, build Blender and run its core tests. */
  readonly has_blender: boolean
  readonly has_static_libs: boolean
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

/** Every library whose dependency closure contains one of the changed libraries. */
function affectedStaticLibraries(
  lock: StaticLibraryLock,
  changed: ReadonlySet<StaticLibrary>,
): ReadonlySet<StaticLibrary> {
  const libraries = Object.keys(lock) as StaticLibrary[]
  return new Set(
    libraries.filter((library) =>
      staticLibraryClosure(lock, [library]).some((dependency) => changed.has(dependency)),
    ),
  )
}

/** A changed library under packages/static-libs/libraries/, or null for a shared package path. */
function staticLibraryFromPath(filePath: string): StaticLibrary | null {
  if (!filePath.startsWith(STATIC_LIBS_LIBRARY_PREFIX)) return null
  const name = filePath.slice(STATIC_LIBS_LIBRARY_PREFIX.length).split("/")[0] ?? ""
  return isStaticLibrary(name) ? name : null
}

type StaticLibsSelection = {
  readonly groups: readonly StaticLibraryGroup[]
  readonly families: ReadonlySet<CanonicalFamily>
}

/** Groups that build an affected library and families that link one; null libraries means all. */
function selectStaticLibs(
  lock: StaticLibraryLock,
  changed: ReadonlySet<StaticLibrary> | null,
): StaticLibsSelection {
  const affected = changed === null ? null : affectedStaticLibraries(lock, changed)
  const touches = (libraries: readonly StaticLibrary[]) =>
    affected === null || libraries.some((library) => affected.has(library))
  const consumers = (Object.keys(FAMILY_STATIC_LIBRARIES) as CanonicalFamily[]).filter((family) =>
    touches(staticLibraryClosure(lock, FAMILY_STATIC_LIBRARIES[family] ?? [])),
  )
  return {
    groups: ALL_STATIC_LIBRARY_GROUPS.filter((group) => touches(STATIC_LIBRARY_GROUPS[group])),
    families: new Set(consumers),
  }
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
  readonly staticLibGroups: readonly StaticLibraryGroup[]
}

type Onboarded = {
  readonly families: readonly CanonicalFamily[]
  readonly guestCrates: readonly GuestCrate[]
}

function fullSelection(onboarded: Onboarded): PlanSelection {
  return {
    families: filterCanonicalFamilies(new Set(CANONICAL_FAMILIES), onboarded.families),
    guests: true,
    tools: true,
    webGpuSdk: true,
    wink: true,
    staticLibGroups: ALL_STATIC_LIBRARY_GROUPS,
  }
}

function buildPlan(
  selection: PlanSelection,
  blender: boolean,
  onboarded: Onboarded,
  reason: SelectionReason,
): CiPlanResult {
  const selectedFamilies = selection.families
  const guests = filterGuestCrates(selection.guests, onboarded.guestCrates)
  const browsers = selectedFamilies.length > 0 ? [...BROWSER_ENGINES] : []
  const pair = computePairSelection(selectedFamilies, onboarded.families)
  return {
    families: { family: selectedFamilies },
    rust_guests: { guest: guests },
    tools: { suite: selection.tools ? ["tools"] : [] },
    browser: { engine: browsers },
    static_libs: { group: selection.staticLibGroups },
    has_families: selectedFamilies.length > 0,
    has_rust_guests: guests.length > 0,
    has_tools: selection.tools,
    has_webgpu_sdk: selection.webGpuSdk,
    has_wink: selection.wink,
    has_blender: blender,
    has_static_libs: selection.staticLibGroups.length > 0,
    has_browser: browsers.length > 0,
    has_pair_qualify: pair.hasPair,
    missing_pair_peer: pair.missingPeer,
    selection_reason: reason,
  }
}

type ScopedChanges = {
  readonly families: Set<CanonicalFamily>
  /** Changed libraries; null when a shared packages/static-libs input changed. */
  staticLibraries: Set<StaticLibrary> | null
  staticLibsTouched: boolean
  webGpuSdk: boolean
  wink: boolean
  blender: boolean
}

const SCOPED_PATH = {
  matched: "matched",
  docs: "docs",
  shared: "shared",
  unknown: "unknown",
} as const

type ScopedPathResult = (typeof SCOPED_PATH)[keyof typeof SCOPED_PATH]

function classifyStaticLibsPath(filePath: string, changes: ScopedChanges): void {
  changes.staticLibsTouched = true
  const library = staticLibraryFromPath(filePath)
  if (library === null) {
    changes.staticLibraries = null
    return
  }
  changes.staticLibraries?.add(library)
}

function classifyPath(filePath: string, changes: ScopedChanges): ScopedPathResult {
  if (isDocsOnlyPath(filePath)) return SCOPED_PATH.docs
  if (isSharedInputPath(filePath)) return SCOPED_PATH.shared
  if (GPU_STACK_PREFIXES.some((prefix) => filePath.startsWith(prefix))) {
    changes.webGpuSdk = true
    return SCOPED_PATH.matched
  }
  if (filePath.startsWith(WINK_PREFIX)) {
    changes.wink = true
    return SCOPED_PATH.matched
  }
  if (filePath.startsWith(BLENDER_PREFIX)) {
    changes.blender = true
    return SCOPED_PATH.matched
  }
  if (filePath.startsWith(STATIC_LIBS_PREFIX)) {
    classifyStaticLibsPath(filePath, changes)
    return SCOPED_PATH.matched
  }
  const family = familyFromPath(filePath)
  if (family === null) return SCOPED_PATH.unknown
  changes.families.add(family)
  return SCOPED_PATH.matched
}

function scopedReason(
  families: readonly CanonicalFamily[],
  changes: ScopedChanges,
): SelectionReason {
  if (changes.families.size === 0 && changes.staticLibsTouched) {
    return SELECTION_REASONS.scopedStaticLibs
  }
  if (families.length > 0) return SELECTION_REASONS.scopedFamilies
  if (changes.webGpuSdk) return SELECTION_REASONS.scopedWebGpuSdk
  if (changes.wink) return SELECTION_REASONS.scopedWink
  if (changes.blender) return SELECTION_REASONS.scopedBlender
  return SELECTION_REASONS.scopedFamilies
}

/** A full matrix also runs for Rust and release changes that do not feed Blender. */
const BLENDER_INPUTS = [
  BLENDER_PREFIX,
  WINK_PREFIX,
  STATIC_LIBS_PREFIX,
  "packages/python/",
  ".github/workflows/blender.yml",
  ".github/workflows/ci.yml",
  ".github/actions/setup-tools/",
  ".github/actions/ubuntu-main-archive/",
  ".github/actions/wasi-sdk/",
  ".github/actions/wasi-libc-cache/",
  ".github/actions/program-sdk/",
  ".github/actions/program-optimizer/",
  ".github/actions/python-driver/",
  "scripts/ci-plan.ts",
  "scripts/wink-cache-key.sh",
  "scripts/download-upstream-archives.ts",
  "scripts/provision-wasi-libc.ts",
  "scripts/resolve-wafflify-cli.ts",
  "scripts/evidence-parse.ts",
  "scripts/format-files.ts",
  "scripts/hardware-qualification-receipt.ts",
  "scripts/known-scene-failure.ts",
  "scripts/qualification-policy.ts",
  "scripts/scene-harness.ts",
  "scripts/scene-matrix.ts",
  "tools/json-strict.ts",
  "tools/licenses/wasi-libc/",
  "tools/notices/",
  "tools/offline/",
  "tools/payloads/archive.ts",
  "tools/payloads/blender.ts",
  "tools/payloads/python-descriptor.ts",
  "tools/pinned-source.ts",
  "tools/process-group.ts",
  "tools/program-license-closure.ts",
  "tools/program-notices.ts",
  "tools/program-spdx.ts",
  "tools/release-schema.ts",
  "tools/runtime-bootstrap.ts",
  "tools/script-templates.ts",
  "tools/sdk-lock.ts",
  "tools/staged-cache/primitives.ts",
  "tools/staged-cache/snapshot.ts",
  "tools/staged-cache/static-library-key.ts",
  "tools/static-libraries.ts",
  "tools/wafflify-cli.ts",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "waffle-sdk.lock.json",
  "tsconfig.json",
].concat(GPU_STACK_PREFIXES)

function affectsBlender(raw: string): boolean {
  const path = normalizePath(raw)
  if (!BLENDER_INPUTS.some((prefix) => path.startsWith(prefix))) return false
  if (
    path.startsWith(BLENDER_PREFIX + "desktop/") ||
    path === BLENDER_PREFIX + "scripts/desktop.ts"
  ) {
    return false
  }
  if (path.startsWith(BLENDER_PREFIX)) return !path.endsWith("/README.md")
  return !/(?:\/tests?\/|\/docs\/|\/README\.md$|\/test\.ts$|\.test\.ts$)/.test(path)
}

export function planCiMatrix(input: CiPlanInput): CiPlanResult {
  const onboarded: Onboarded = {
    families: input.onboardedFamilies ?? ONBOARDED_FAMILIES,
    guestCrates: input.onboardedGuestCrates ?? ONBOARDED_GUEST_CRATES,
  }

  const blender =
    input.eventName === CI_EVENTS.workflowDispatch ||
    !input.changedFiles?.length ||
    input.changedFiles.some(affectsBlender)
  if (input.eventName !== CI_EVENTS.pullRequest) {
    return buildPlan(fullSelection(onboarded), blender, onboarded, SELECTION_REASONS.fullEvent)
  }
  if (input.changedFiles === null || input.changedFiles.length === 0) {
    return buildPlan(fullSelection(onboarded), blender, onboarded, SELECTION_REASONS.incompleteDiff)
  }

  const changes: ScopedChanges = {
    families: new Set(),
    staticLibraries: new Set(),
    staticLibsTouched: false,
    webGpuSdk: false,
    wink: false,
    blender: false,
  }
  let allDocsOnly = true
  for (const rawPath of input.changedFiles) {
    const result = classifyPath(normalizePath(rawPath), changes)
    if (result === SCOPED_PATH.docs) continue
    allDocsOnly = false
    if (result === SCOPED_PATH.shared) {
      return buildPlan(fullSelection(onboarded), blender, onboarded, SELECTION_REASONS.sharedInput)
    }
    if (result === SCOPED_PATH.unknown) {
      return buildPlan(fullSelection(onboarded), blender, onboarded, SELECTION_REASONS.unknownPath)
    }
  }

  if (allDocsOnly) {
    const docsOnly = {
      families: [],
      guests: false,
      tools: true,
      webGpuSdk: false,
      wink: false,
      staticLibGroups: [],
    }
    return buildPlan(docsOnly, blender, onboarded, SELECTION_REASONS.docsOnly)
  }

  const staticLibs = changes.staticLibsTouched
    ? selectStaticLibs(
        input.staticLibraryLock ?? readStaticLibraryLock(REPO_ROOT),
        changes.staticLibraries,
      )
    : { groups: [], families: new Set<CanonicalFamily>() }
  const requestedFamilies = expandRequiredProviderFamilies(
    Array.from(changes.families.union(staticLibs.families)),
    input.requiresByFamily ?? FAMILY_PAYLOAD_REQUIRES,
  )
  const families = filterCanonicalFamilies(
    new Set(
      requestedFamilies.filter((family): family is CanonicalFamily =>
        CANONICAL_FAMILY_SET.has(family),
      ),
    ),
    onboarded.families,
  )
  const selection: PlanSelection = {
    families,
    guests: families.some((family) => PAIR_FAMILIES.has(family)),
    tools: true,
    // The GPU stack job builds Wink and tests libepoxy over it, so a Wink change runs it.
    webGpuSdk: changes.webGpuSdk || changes.wink,
    // wink_waffle.c compiles against the WebGPU SDK headers.
    wink: changes.wink || changes.webGpuSdk,
    staticLibGroups: staticLibs.groups,
  }
  return buildPlan(selection, blender, onboarded, scopedReason(families, changes))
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

function readChangedFiles(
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
    `static_libs=${JSON.stringify(plan.static_libs)}`,
    `has_families=${String(plan.has_families)}`,
    `has_rust_guests=${String(plan.has_rust_guests)}`,
    `has_tools=${String(plan.has_tools)}`,
    `has_webgpu_sdk=${String(plan.has_webgpu_sdk)}`,
    `has_wink=${String(plan.has_wink)}`,
    `has_blender=${String(plan.has_blender)}`,
    `has_static_libs=${String(plan.has_static_libs)}`,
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
    eventName === CI_EVENTS.pullRequest || eventName === CI_EVENTS.push
      ? readChangedFiles(process.env.CI_BASE_SHA, process.env.CI_HEAD_SHA)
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
