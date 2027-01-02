import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { basename, resolve, sep } from "node:path"
import { readWasiLibcPin, runtimeBuildInputs, type WasiTarget } from "@waffle-os/runtime/tooling"
import {
  goStdNoticePaths,
  goStdVersion,
  LINKED_LIBRARY,
  rustSdkStdNoticePaths,
  rustStdNoticePaths,
  rustStdVersion,
  systemLibrary,
  wasiLibcNoticePaths,
} from "./notices/library-notices.ts"
import {
  cargoNoticeSections,
  noticeFile,
  readCargoMetadata,
  selectedCargoPackages,
  wasmFile,
} from "./program-notices.ts"
import {
  LICENSE_POLICY,
  assertCategoryPermitted,
  assertGpl2OnlyCompatible,
  combineComponentLicenses,
  evaluateSpdxExpression,
  normalizeUpstreamLicenseLabel,
  type LicenseCategory,
  type LicensePolicy,
} from "./program-spdx.ts"
import {
  BASE_FAMILIES,
  COPYLEFT_OPT_IN_FAMILIES,
  isProgramCopiesFile,
  RELEASE_PROGRAMS,
  requiredTargetsForFamily,
  type KnownFamily,
  RUST_SDK_LIBRARY,
  usesRustSdk,
} from "./release-schema.ts"
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts"
import type { EmbeddedLicenseMarker } from "./script-templates.ts"
import type { NoticeSection } from "./notices/source-notices.ts"

/**
 * Its own code is offered under three licenses. musl, cloudlibc, dlmalloc and musl-fts, and the
 * FreeBSD, TRE and Sun code inside musl, each keep their own.
 */
const WASI_LIBC_SPDX =
  "(Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT) AND MIT AND BSD-2-Clause AND BSD-3-Clause AND ISC AND SunPro AND CC0-1.0"
/** The Rust project's code, its Unicode tables, and the libm and compiler-rt ports it compiles in. */
const RUST_STD_SPDX =
  "(MIT OR Apache-2.0) AND MIT AND BSD-2-Clause AND SunPro AND Unicode-3.0 AND Apache-2.0 WITH LLVM-exception"
const RUST_STD_SOURCE = "https://github.com/rust-lang/rust"
/**
 * Go's own code, the notices its ports of others' code keep, Google's in the profile reader, and
 * the data its tables of characters and of HTML's entities are made from.
 * The files that Waffle's build of Go changes keep Go's license.
 */
const GO_STD_SPDX =
  "BSD-3-Clause AND BSD-2-Clause AND BSD-1-Clause AND MIT AND Apache-2.0 AND SunPro AND Unicode-3.0 AND ISO-permission AND LicenseRef-Cephes"
const GO_STD_SOURCE = "https://go.googlesource.com/go"
/** Licenses of third-party code a crate compiles in but leaves out of its `license` field. */
const BUNDLED_CRATE_SPDX: ReadonlyMap<string, string> = new Map([
  ["crc-fast", "Zlib"], // Mark Adler's crccomb.c, in src/combine.rs
  ["crossbeam-channel", "BSD-2-Clause"], // Dmitry Vyukov's queue, in src/flavors/array.rs
  ["futures-channel", "BSD-2-Clause"], // Dmitry Vyukov's queue, in src/mpsc/queue.rs
  ["hyperloglogplus", "SunPro"], // FreeBSD's logarithm, in src/log.rs
  ["zstd-sys", "BSD-3-Clause"], // Zstandard
])
const BASE_FAMILY_SET: ReadonlySet<string> = new Set(BASE_FAMILIES)
const COPYLEFT_OPT_IN_SET: ReadonlySet<string> = new Set(COPYLEFT_OPT_IN_FAMILIES)

export const SPDX_CLOSURE_SCHEMA = "waffle-spdx-closure/1"

export const SPDX_COMPONENT_ROLE = {
  PACKAGE: "package",
  UPSTREAM: "upstream",
  CARGO_DEPENDENCY: "cargo-dependency",
  WASI_LIBC: "wasi-libc",
  RUST_STD: "rust-std",
  GO_STD: "go-std",
} as const

export type SpdxComponentRole = (typeof SPDX_COMPONENT_ROLE)[keyof typeof SPDX_COMPONENT_ROLE]

export interface LicenseTextRecord {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export interface SpdxComponentRecord {
  readonly name: string
  readonly version: string
  readonly role: SpdxComponentRole
  readonly source?: string | null
  readonly declaredSpdx: string
  readonly selectedBranches: readonly string[]
  readonly effectiveSpdx: string
  readonly category: LicenseCategory
  readonly licenseTexts: readonly { readonly path: string; readonly sha256: string }[]
}

export interface ArtifactSpdxBinding {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
  readonly effectiveSpdx: string
  readonly selectedBranches: readonly string[]
  readonly category: LicenseCategory
  readonly componentCount: number
}

export interface PackageSpdxClosure {
  readonly schema: typeof SPDX_CLOSURE_SCHEMA
  readonly policy: LicensePolicy
  readonly inBaseClosure: boolean
  readonly declaredSpdx: string
  readonly selectedBranches: readonly string[]
  readonly effectiveSpdx: string
  readonly category: LicenseCategory
  readonly licenseTexts: readonly LicenseTextRecord[]
  readonly components: readonly SpdxComponentRecord[]
  readonly artifacts: readonly ArtifactSpdxBinding[]
}

export interface AdmittedLogicalArtifact {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export interface UpstreamLicenseDeclaration {
  readonly name: string
  readonly version: string
  readonly declaredSpdx: string
  readonly source?: string | null
  readonly licenseTextPaths: readonly string[]
}

export interface CargoGraphInput {
  readonly manifestRoot: string
  readonly roots: readonly string[]
  readonly targets?: readonly WasiTarget[]
  readonly features?: string
  readonly noDefaultFeatures?: boolean
  readonly manifestPath?: string
  readonly metadataByTarget?: ReadonlyMap<WasiTarget, unknown>
}

export interface CollectSpdxClosureOptions {
  readonly family: KnownFamily
  readonly packageName: string
  readonly packageVersion: string
  readonly declaredSpdx: string
  readonly packageLicensePaths: readonly string[]
  readonly admittedRoot: string
  readonly artifacts: readonly AdmittedLogicalArtifact[]
  readonly upstreams?: readonly UpstreamLicenseDeclaration[]
  readonly cargoGraphs?: readonly CargoGraphInput[]
  readonly embeddedLicenseMarkers?: readonly EmbeddedLicenseMarker[]
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function readVerifiedAdmittedArtifact(
  admittedRoot: string,
  artifact: AdmittedLogicalArtifact,
): Buffer {
  const resolvedRoot = resolve(admittedRoot)
  const fullPath = resolve(resolvedRoot, artifact.path)
  assert.ok(
    fullPath.startsWith(resolvedRoot + sep),
    `Admitted artifact escapes root: ${artifact.path}`,
  )
  assertNoSymlinkPath(fullPath, resolvedRoot)
  assert.ok(existsSync(fullPath), `Missing admitted artifact on disk: ${artifact.path}`)
  const stat = lstatSync(fullPath)
  assert.ok(stat.isFile(), `Admitted artifact must be a regular file: ${artifact.path}`)
  const bytes = readFileSync(fullPath)
  assert.equal(
    bytes.byteLength,
    artifact.bytes,
    `Admitted artifact byte length drift for ${artifact.path}`,
  )
  assert.equal(
    sha256Hex(bytes),
    artifact.sha256,
    `Admitted artifact sha256 drift for ${artifact.path}`,
  )
  return bytes
}

/**
 * Determine fixed license policy strictly from canonical base and opt-in sets.
 * Never infer permission from a requested subset.
 */
export function familyLicensePolicy(family: KnownFamily): {
  readonly inBaseClosure: boolean
  readonly policy: LicensePolicy
} {
  const inBaseClosure = BASE_FAMILY_SET.has(family)
  if (inBaseClosure) {
    return { inBaseClosure: true, policy: LICENSE_POLICY.PERMISSIVE }
  }
  const policy = COPYLEFT_OPT_IN_SET.has(family)
    ? LICENSE_POLICY.COPYLEFT_OPT_IN
    : LICENSE_POLICY.PERMISSIVE
  return { inBaseClosure: false, policy }
}

function recordAdmittedLicenseTexts(
  admittedRoot: string,
  relPaths: readonly string[],
  artifactsByPath: ReadonlyMap<string, AdmittedLogicalArtifact>,
  registry: Map<string, LicenseTextRecord>,
): { readonly path: string; readonly sha256: string }[] {
  assert.ok(relPaths.length > 0, "Component must declare at least one license text path")
  const refs: { readonly path: string; readonly sha256: string }[] = []
  for (const relPath of relPaths.toSorted()) {
    const artifact = artifactsByPath.get(relPath)
    assert.ok(artifact, `License text "${relPath}" must be part of the admitted artifact inventory`)
    readVerifiedAdmittedArtifact(admittedRoot, artifact)
    registry.set(artifact.path, {
      path: artifact.path,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    })
    refs.push({ path: artifact.path, sha256: artifact.sha256 })
  }
  return refs
}

interface VerifiedNoticeArtifact {
  readonly path: string
  readonly text: string
  readonly sections: ReadonlyMap<string, string>
  readonly bytes: number
  readonly sha256: string
}

function parseNoticeSections(text: string): Map<string, string> {
  const sections = new Map<string, string>()
  const normalized = text.replace(/\r\n/g, "\n")
  const matches = Array.from(normalized.matchAll(/^## ([^\n]+ \/ [^\n]+)\n/gm))
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!
    const heading = match[1]!.trim()
    const bodyStart = match.index! + match[0].length
    const bodyEnd = i + 1 < matches.length ? matches[i + 1]!.index! : normalized.length
    sections.set(heading, normalized.slice(bodyStart, bodyEnd).trim())
  }
  return sections
}

function loadAdmittedNotices(options: CollectSpdxClosureOptions): VerifiedNoticeArtifact[] {
  return options.artifacts
    .filter((artifact) => noticeFile.test(artifact.path))
    .map((artifact) => {
      const text = readVerifiedAdmittedArtifact(options.admittedRoot, artifact).toString("utf8")
      return {
        path: artifact.path,
        text,
        sections: parseNoticeSections(text),
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      }
    })
}

function assertFamilyProgramArtifactsPresent(
  family: KnownFamily,
  artifacts: readonly AdmittedLogicalArtifact[],
): void {
  const actualIds = artifacts
    .filter((artifact) => wasmFile.test(artifact.path) && !isProgramCopiesFile(artifact.path))
    .map((artifact) => basename(artifact.path, ".wasm"))
  actualIds.sort()
  const expectedIds = Array.from(RELEASE_PROGRAMS[family])
  expectedIds.sort()
  assert.deepEqual(
    actualIds,
    expectedIds,
    `Family ${family} SPDX closure Wasm inventory disagrees with canonical programs`,
  )
}

interface LinkedLibraryDeclaration {
  readonly name: string
  readonly version: string
  readonly role: SpdxComponentRole
  readonly source: string
  readonly declaredSpdx: string
  readonly noticePaths: (
    notices: readonly { readonly path: string; readonly text: string }[],
    context: string,
  ) => readonly string[]
}

/** The release and commit of the wasi-libc that the pinned runtime ships and every guest links. */
function pinnedWasiLibcVersion(): string {
  const pin = readWasiLibcPin(runtimeBuildInputs().root)
  return `${pin.tag}+${pin.commit.slice(0, 12)}`
}

function wasiLibcDeclaration(): LinkedLibraryDeclaration {
  const pin = readWasiLibcPin(runtimeBuildInputs().root)
  return {
    name: "wasi-libc",
    version: pinnedWasiLibcVersion(),
    role: SPDX_COMPONENT_ROLE.WASI_LIBC,
    source: pin.sourceUrl,
    declaredSpdx: WASI_LIBC_SPDX,
    noticePaths: wasiLibcNoticePaths,
  }
}

const RUST_STD_DECLARATION = {
  name: "Rust standard library",
  role: SPDX_COMPONENT_ROLE.RUST_STD,
  declaredSpdx: RUST_STD_SPDX,
}

/** The precompiled library of the stable toolchain, or the one that the Rust SDK builds. */
function rustStdDeclaration(family: KnownFamily): LinkedLibraryDeclaration {
  if (usesRustSdk(family)) {
    const { version, archive } = RUST_SDK_LIBRARY
    const own = { version, source: archive.url, noticePaths: rustSdkStdNoticePaths }
    return { ...RUST_STD_DECLARATION, ...own }
  }
  const own = {
    version: rustStdVersion(),
    source: RUST_STD_SOURCE,
    noticePaths: rustStdNoticePaths,
  }
  return { ...RUST_STD_DECLARATION, ...own }
}

function goStdDeclaration(): LinkedLibraryDeclaration {
  return {
    name: "Go standard library",
    version: goStdVersion(),
    role: SPDX_COMPONENT_ROLE.GO_STD,
    source: GO_STD_SOURCE,
    declaredSpdx: GO_STD_SPDX,
    noticePaths: goStdNoticePaths,
  }
}

/** The libraries a family links that neither its upstream locks nor its Cargo graphs name. */
function linkedLibraryDeclarations(
  options: CollectSpdxClosureOptions,
): readonly LinkedLibraryDeclaration[] {
  if (!options.artifacts.some((artifact) => wasmFile.test(artifact.path))) return []
  if (systemLibrary(options.family) === LINKED_LIBRARY.GO_STD) return [goStdDeclaration()]
  if ((options.cargoGraphs ?? []).length === 0) return [wasiLibcDeclaration()]
  return [rustStdDeclaration(options.family), wasiLibcDeclaration()]
}

function collectLinkedLibraryComponent(
  library: LinkedLibraryDeclaration,
  family: KnownFamily,
  admittedNotices: readonly VerifiedNoticeArtifact[],
  policy: LicensePolicy,
  licenseRegistry: Map<string, LicenseTextRecord>,
): SpdxComponentRecord {
  const matchedPaths = library.noticePaths(
    admittedNotices.map(({ path, text }) => ({ path, text })),
    `Family ${family}`,
  )
  const evaluation = evaluateSpdxExpression(
    library.declaredSpdx,
    policy,
    `${family} ${library.name}`,
  )
  const licenseTexts = matchedPaths.map((matchedPath) => {
    const found = admittedNotices.find((entry) => entry.path === matchedPath)
    assert.ok(found, `Missing admitted notice artifact ${matchedPath}`)
    licenseRegistry.set(found.path, { path: found.path, bytes: found.bytes, sha256: found.sha256 })
    return { path: found.path, sha256: found.sha256 }
  })
  return {
    name: library.name,
    version: library.version,
    role: library.role,
    source: library.source,
    declaredSpdx: library.declaredSpdx,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts,
  }
}

function noticeMatchesAllCargoFiles(
  notice: VerifiedNoticeArtifact,
  requiredSections: readonly { readonly heading: string; readonly expectedBody: string }[],
): boolean {
  return requiredSections.every(({ heading, expectedBody }) => {
    const actualBody = notice.sections.get(heading)
    return actualBody !== undefined && actualBody.length > 0 && actualBody === expectedBody
  })
}

function matchCargoAdmittedNotices(
  pkgName: string,
  pkgVersion: string,
  noticeSections: readonly NoticeSection[],
  admittedNotices: readonly VerifiedNoticeArtifact[],
  family: KnownFamily,
  licenseRegistry: Map<string, LicenseTextRecord>,
): { readonly path: string; readonly sha256: string }[] {
  assert.ok(
    admittedNotices.length > 0,
    `${family}: Cargo dependency ${pkgName}@${pkgVersion} requires an admitted notice artifact`,
  )
  assert.ok(
    noticeSections.length > 0,
    `${family}: Cargo dependency ${pkgName}@${pkgVersion} has no license files`,
  )
  const requiredSections = noticeSections.map(({ heading, body }) => ({
    heading,
    expectedBody: body.replace(/\r\n/g, "\n").trim(),
  }))
  const matched = admittedNotices.filter((notice) =>
    noticeMatchesAllCargoFiles(notice, requiredSections),
  )
  assert.ok(
    matched.length > 0,
    `${family}: admitted notices missing exact section or license text for Cargo crate ${pkgName}@${pkgVersion}`,
  )
  return matched.map((notice) => {
    licenseRegistry.set(notice.path, {
      path: notice.path,
      bytes: notice.bytes,
      sha256: notice.sha256,
    })
    return { path: notice.path, sha256: notice.sha256 }
  })
}

function buildCargoSpdxComponent(
  pkg: Record<string, unknown>,
  family: KnownFamily,
  policy: LicensePolicy,
  admittedNotices: readonly VerifiedNoticeArtifact[],
  licenseRegistry: Map<string, LicenseTextRecord>,
): SpdxComponentRecord {
  const pkgName = String(pkg.name)
  const pkgVersion = String(pkg.version)
  const rawLicense = typeof pkg.license === "string" ? pkg.license : undefined
  assert.ok(
    rawLicense && rawLicense.trim().length > 0,
    `${family}: Cargo crate ${pkgName} ${pkgVersion} is missing an SPDX license field`,
  )
  const source = typeof pkg.source === "string" ? pkg.source : null
  const own = normalizeUpstreamLicenseLabel(rawLicense)
  const bundled = BUNDLED_CRATE_SPDX.get(pkgName)
  const declaredSpdx = bundled === undefined ? own : `(${own}) AND ${bundled}`
  const evaluation = evaluateSpdxExpression(
    declaredSpdx,
    policy,
    `${family} crate ${pkgName}@${pkgVersion}`,
    { crate: { name: pkgName, source } },
  )
  assertCategoryPermitted(evaluation.category, policy, `${family} crate ${pkgName}`)
  const refs = matchCargoAdmittedNotices(
    pkgName,
    pkgVersion,
    cargoNoticeSections(pkg),
    admittedNotices,
    family,
    licenseRegistry,
  )
  return {
    name: pkgName,
    version: pkgVersion,
    role: SPDX_COMPONENT_ROLE.CARGO_DEPENDENCY,
    source,
    declaredSpdx,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts: refs,
  }
}

function resolveGraphTargets(graph: CargoGraphInput, family: KnownFamily): readonly WasiTarget[] {
  const allowed = new Set<WasiTarget>(requiredTargetsForFamily(family))
  if (graph.targets === undefined) return Array.from(allowed)
  assert.ok(graph.targets.length > 0, `${family}: Cargo graph targets must be non-empty`)
  const unique = Array.from(new Set(graph.targets))
  for (const target of unique) {
    assert.ok(
      allowed.has(target),
      `${family}: unexpected Cargo graph target ${target} (allowed: ${Array.from(allowed).join(", ")})`,
    )
  }
  return unique
}

function collectGraphSelectedPackages(
  graph: CargoGraphInput,
  family: KnownFamily,
  coveredTargets: Set<WasiTarget>,
): Map<string, Record<string, unknown>> {
  const targets = resolveGraphTargets(graph, family)
  const merged = new Map<string, Record<string, unknown>>()
  for (const target of targets) {
    coveredTargets.add(target)
    const metadata =
      graph.metadataByTarget?.get(target) ??
      readCargoMetadata(
        graph.manifestRoot,
        graph.features,
        graph.manifestPath,
        target,
        graph.noDefaultFeatures ?? false,
      )
    for (const [id, pkg] of selectedCargoPackages(metadata, graph.roots)) {
      merged.set(id, pkg)
    }
  }
  return merged
}

function collectCargoComponents(
  graphs: readonly CargoGraphInput[],
  family: KnownFamily,
  policy: LicensePolicy,
  admittedNotices: readonly VerifiedNoticeArtifact[],
  licenseRegistry: Map<string, LicenseTextRecord>,
): SpdxComponentRecord[] {
  if (graphs.length === 0) return []
  const seenIds = new Set<string>()
  const byNameVersion = new Map<string, SpdxComponentRecord>()
  const coveredTargets = new Set<WasiTarget>()
  for (const graph of graphs) {
    const selected = collectGraphSelectedPackages(graph, family, coveredTargets)
    const selectedIds = Array.from(selected.keys())
    selectedIds.sort()
    for (const id of selectedIds) {
      if (seenIds.has(id)) continue
      seenIds.add(id)
      const component = buildCargoSpdxComponent(
        selected.get(id)!,
        family,
        policy,
        admittedNotices,
        licenseRegistry,
      )
      const key = `${component.name}@${component.version}`
      const existing = byNameVersion.get(key)
      if (!existing) {
        byNameVersion.set(key, component)
        continue
      }
      assert.equal(
        component.declaredSpdx,
        existing.declaredSpdx,
        `${family}: conflicting SPDX declarations across Cargo workspaces for ${key}`,
      )
      assert.equal(
        component.effectiveSpdx,
        existing.effectiveSpdx,
        `${family}: conflicting effective SPDX across Cargo workspaces for ${key}`,
      )
      assert.equal(
        component.category,
        existing.category,
        `${family}: conflicting license category across Cargo workspaces for ${key}`,
      )
      if (existing.source === null && component.source !== null) {
        byNameVersion.set(key, component)
      }
    }
  }
  const expectedTargets = Array.from(requiredTargetsForFamily(family))
  expectedTargets.sort()
  const actualTargets = Array.from(coveredTargets)
  actualTargets.sort()
  assert.deepEqual(
    actualTargets,
    expectedTargets,
    `${family}: Cargo graph targets must cover all required family targets`,
  )
  const keys = Array.from(byNameVersion.keys())
  keys.sort()
  return keys.map((key) => byNameVersion.get(key)!)
}

export function assertUniqueSpdxComponents(
  components: readonly SpdxComponentRecord[],
  context: string,
): void {
  const seen = new Set<string>()
  for (const component of components) {
    const key = `${component.role}:${component.name}@${component.version}`
    assert.ok(!seen.has(key), `${context}: duplicate SPDX component ${key}`)
    seen.add(key)
  }
}

export function collectFamilySpdxClosure(options: CollectSpdxClosureOptions): PackageSpdxClosure {
  const { inBaseClosure, policy } = familyLicensePolicy(options.family)
  const artifactsByPath = new Map<string, AdmittedLogicalArtifact>()
  for (const artifact of options.artifacts) {
    assert.ok(!artifactsByPath.has(artifact.path), `Duplicate admitted artifact: ${artifact.path}`)
    artifactsByPath.set(artifact.path, artifact)
  }

  const licenseRegistry = new Map<string, LicenseTextRecord>()
  const components: SpdxComponentRecord[] = []

  const pkgNormalized = normalizeUpstreamLicenseLabel(options.declaredSpdx)
  const pkgEval = evaluateSpdxExpression(pkgNormalized, policy, `${options.family} package`)
  assertCategoryPermitted(pkgEval.category, policy, `${options.family} package`)
  components.push({
    name: options.packageName,
    version: options.packageVersion,
    role: SPDX_COMPONENT_ROLE.PACKAGE,
    source: null,
    declaredSpdx: pkgNormalized,
    selectedBranches: pkgEval.selectedBranches,
    effectiveSpdx: pkgEval.effectiveSpdx,
    category: pkgEval.category,
    licenseTexts: recordAdmittedLicenseTexts(
      options.admittedRoot,
      options.packageLicensePaths,
      artifactsByPath,
      licenseRegistry,
    ),
  })

  for (const upstream of options.upstreams ?? []) {
    const normalized = normalizeUpstreamLicenseLabel(upstream.declaredSpdx)
    const evaluation = evaluateSpdxExpression(
      normalized,
      policy,
      `${options.family} upstream ${upstream.name}`,
      { upstream: upstream.name },
    )
    assertCategoryPermitted(
      evaluation.category,
      policy,
      `${options.family} upstream ${upstream.name}`,
    )
    components.push({
      name: upstream.name,
      version: upstream.version,
      role: SPDX_COMPONENT_ROLE.UPSTREAM,
      source: upstream.source ?? null,
      declaredSpdx: normalized,
      selectedBranches: evaluation.selectedBranches,
      effectiveSpdx: evaluation.effectiveSpdx,
      category: evaluation.category,
      licenseTexts: recordAdmittedLicenseTexts(
        options.admittedRoot,
        upstream.licenseTextPaths,
        artifactsByPath,
        licenseRegistry,
      ),
    })
  }

  assertFamilyProgramArtifactsPresent(options.family, options.artifacts)
  const admittedNotices = loadAdmittedNotices(options)

  const cargoComponents = collectCargoComponents(
    options.cargoGraphs ?? [],
    options.family,
    policy,
    admittedNotices,
    licenseRegistry,
  )
  components.push(...cargoComponents)

  for (const library of linkedLibraryDeclarations(options)) {
    components.push(
      collectLinkedLibraryComponent(
        library,
        options.family,
        admittedNotices,
        policy,
        licenseRegistry,
      ),
    )
  }

  assertUniqueSpdxComponents(components, `Family ${options.family}`)
  assertGpl2OnlyCompatible(components, `Family ${options.family}`)

  const {
    selectedBranches: allBranches,
    effectiveSpdx,
    category,
  } = combineComponentLicenses(components)
  const declaredBranchSet = new Set(allBranches)
  for (const marker of options.embeddedLicenseMarkers ?? []) {
    const evaluation = evaluateSpdxExpression(
      marker.expression,
      LICENSE_POLICY.COPYLEFT_OPT_IN,
      `${options.family}: ${marker.path}`,
    )
    const missing = evaluation.selectedBranches.filter((branch) => !declaredBranchSet.has(branch))
    assert.equal(
      missing.length,
      0,
      `${options.family}: ${marker.path} embeds code marked ${marker.expression}, and no closure component declares ${missing.join(", ")}`,
    )
  }
  assertCategoryPermitted(category, policy, `Family ${options.family} closure`)

  const orderedArtifacts = options.artifacts
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .map((artifact) => ({
      path: artifact.path,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
      effectiveSpdx,
      selectedBranches: allBranches,
      category,
      componentCount: components.length,
    }))

  const licenseTexts = Array.from(licenseRegistry.values())
  licenseTexts.sort((left, right) => left.path.localeCompare(right.path))

  return {
    schema: SPDX_CLOSURE_SCHEMA,
    policy,
    inBaseClosure,
    declaredSpdx: pkgNormalized,
    selectedBranches: allBranches,
    effectiveSpdx,
    category,
    licenseTexts,
    components,
    artifacts: orderedArtifacts,
  }
}
