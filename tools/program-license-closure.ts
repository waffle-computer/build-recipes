import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { resolve, sep } from "node:path"
import {
  readWasiLibcPin,
  runtimeBuildInputs,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  cargoLicenseFiles,
  noticeFile,
  readCargoMetadata,
  selectedCargoPackages,
  wasiLibcNoticePaths,
  wasmFile,
} from "./program-notices.ts"
import {
  LICENSE_CATEGORY,
  LICENSE_POLICY,
  assertCategoryPermitted,
  assertGpl2OnlyCompatible,
  combineEffectiveSpdx,
  evaluateSpdxExpression,
  normalizeUpstreamLicenseLabel,
  type LicenseCategory,
  type LicensePolicy,
} from "./program-spdx.ts"
import { BASE_FAMILIES, COPYLEFT_OPT_IN_FAMILIES, type CanonicalFamily } from "./release-schema.ts"
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts"

const WASI_LIBC_SPDX = "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT"
const BASE_FAMILY_SET: ReadonlySet<string> = new Set(BASE_FAMILIES)
const COPYLEFT_OPT_IN_SET: ReadonlySet<string> = new Set(COPYLEFT_OPT_IN_FAMILIES)

export const SPDX_CLOSURE_SCHEMA = "waffle-spdx-closure/1"

export const SPDX_COMPONENT_ROLE = {
  PACKAGE: "package",
  UPSTREAM: "upstream",
  CARGO_DEPENDENCY: "cargo-dependency",
  WASI_LIBC: "wasi-libc",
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
  readonly manifestPath?: string
  readonly metadataByTarget?: ReadonlyMap<WasiTarget, unknown>
}

export interface CollectSpdxClosureOptions {
  readonly family: CanonicalFamily
  readonly packageName: string
  readonly packageVersion: string
  readonly declaredSpdx: string
  readonly packageLicensePaths: readonly string[]
  readonly admittedRoot: string
  readonly artifacts: readonly AdmittedLogicalArtifact[]
  readonly upstreams?: readonly UpstreamLicenseDeclaration[]
  readonly cargoGraphs?: readonly CargoGraphInput[]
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
export function familyLicensePolicy(family: CanonicalFamily): {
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

function collectWasiLibcComponent(
  options: CollectSpdxClosureOptions,
  policy: LicensePolicy,
  licenseRegistry: Map<string, LicenseTextRecord>,
): SpdxComponentRecord | undefined {
  const shipsWasm = options.artifacts.some((artifact) => wasmFile.test(artifact.path))
  if (!shipsWasm) return undefined
  const noticeArtifacts = options.artifacts
    .filter((artifact) => noticeFile.test(artifact.path))
    .map((artifact) => ({
      path: artifact.path,
      text: readVerifiedAdmittedArtifact(options.admittedRoot, artifact).toString("utf8"),
      bytes: artifact.bytes,
      sha256: artifact.sha256,
    }))
  const matchedPaths = wasiLibcNoticePaths(
    noticeArtifacts.map(({ path, text }) => ({ path, text })),
    `Family ${options.family}`,
  )
  const evaluation = evaluateSpdxExpression(WASI_LIBC_SPDX, policy, `${options.family} wasi-libc`)
  const textRefs: { readonly path: string; readonly sha256: string }[] = []
  for (const matchedPath of matchedPaths) {
    const found = noticeArtifacts.find((entry) => entry.path === matchedPath)
    assert.ok(found, `Missing admitted notice artifact ${matchedPath}`)
    licenseRegistry.set(found.path, {
      path: found.path,
      bytes: found.bytes,
      sha256: found.sha256,
    })
    textRefs.push({ path: found.path, sha256: found.sha256 })
  }
  const libcPin = readWasiLibcPin(runtimeBuildInputs().root)
  return {
    name: "wasi-libc",
    version: `${libcPin.tag}+${libcPin.commit.slice(0, 12)}`,
    role: SPDX_COMPONENT_ROLE.WASI_LIBC,
    source: libcPin.sourceUrl,
    declaredSpdx: WASI_LIBC_SPDX,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts: textRefs,
  }
}

function recordCargoLicenseFile(
  pkgName: string,
  pkgVersion: string,
  diskFile: string,
  licenseRegistry: Map<string, LicenseTextRecord>,
): { readonly path: string; readonly sha256: string } {
  const bytes = readFileSync(diskFile)
  const digest = sha256Hex(bytes)
  const logicalPath = `cargo/${pkgName}-${pkgVersion}/${diskFile.split("/").at(-1)}`
  licenseRegistry.set(logicalPath, {
    path: logicalPath,
    bytes: bytes.byteLength,
    sha256: digest,
  })
  return { path: logicalPath, sha256: digest }
}

function buildCargoSpdxComponent(
  pkg: Record<string, unknown>,
  family: CanonicalFamily,
  policy: LicensePolicy,
  licenseRegistry: Map<string, LicenseTextRecord>,
): SpdxComponentRecord {
  const pkgName = String(pkg.name)
  const pkgVersion = String(pkg.version)
  const rawLicense = typeof pkg.license === "string" ? pkg.license : undefined
  assert.ok(
    rawLicense && rawLicense.trim().length > 0,
    `${family}: Cargo crate ${pkgName} ${pkgVersion} is missing an SPDX license field`,
  )
  const normalized = normalizeUpstreamLicenseLabel(rawLicense)
  const evaluation = evaluateSpdxExpression(
    normalized,
    policy,
    `${family} crate ${pkgName}@${pkgVersion}`,
  )
  assertCategoryPermitted(evaluation.category, policy, `${family} crate ${pkgName}`)
  const refs = cargoLicenseFiles(pkg)
    .toSorted()
    .map((diskFile) => recordCargoLicenseFile(pkgName, pkgVersion, diskFile, licenseRegistry))
  return {
    name: pkgName,
    version: pkgVersion,
    role: SPDX_COMPONENT_ROLE.CARGO_DEPENDENCY,
    source: typeof pkg.source === "string" ? pkg.source : null,
    declaredSpdx: normalized,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts: refs,
  }
}

function collectGraphSelectedPackages(
  graph: CargoGraphInput,
): Map<string, Record<string, unknown>> {
  const targets = graph.targets && graph.targets.length > 0 ? graph.targets : [wasiTarget]
  const merged = new Map<string, Record<string, unknown>>()
  for (const target of targets) {
    const metadata =
      graph.metadataByTarget?.get(target) ??
      readCargoMetadata(graph.manifestRoot, graph.features, graph.manifestPath, target)
    for (const [id, pkg] of selectedCargoPackages(metadata, graph.roots)) {
      merged.set(id, pkg)
    }
  }
  return merged
}

function collectCargoComponents(
  graphs: readonly CargoGraphInput[],
  family: CanonicalFamily,
  policy: LicensePolicy,
  licenseRegistry: Map<string, LicenseTextRecord>,
): SpdxComponentRecord[] {
  const seenIds = new Set<string>()
  const components: SpdxComponentRecord[] = []
  for (const graph of graphs) {
    const selected = collectGraphSelectedPackages(graph)
    for (const id of Array.from(selected.keys()).toSorted()) {
      if (seenIds.has(id)) continue
      seenIds.add(id)
      components.push(buildCargoSpdxComponent(selected.get(id)!, family, policy, licenseRegistry))
    }
  }
  return components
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

  const cargoComponents = collectCargoComponents(
    options.cargoGraphs ?? [],
    options.family,
    policy,
    licenseRegistry,
  )
  components.push(...cargoComponents)

  const wasiLibc = collectWasiLibcComponent(options, policy, licenseRegistry)
  if (wasiLibc) components.push(wasiLibc)

  assertUniqueSpdxComponents(components, `Family ${options.family}`)
  assertGpl2OnlyCompatible(components, `Family ${options.family}`)

  const allBranches = Array.from(
    new Set(components.flatMap((component) => component.selectedBranches)),
  ).toSorted()
  const effectiveSpdx = combineEffectiveSpdx(allBranches)
  const category: LicenseCategory = components.some(
    (component) => component.category === LICENSE_CATEGORY.COPYLEFT,
  )
    ? LICENSE_CATEGORY.COPYLEFT
    : LICENSE_CATEGORY.PERMISSIVE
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

  const licenseTexts = Array.from(licenseRegistry.values()).toSorted((left, right) =>
    left.path.localeCompare(right.path),
  )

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
