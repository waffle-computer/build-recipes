import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { resolve, sep } from "node:path"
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
  readonly diskPath: string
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
  readonly features?: string
  readonly manifestPath?: string
  readonly metadata?: unknown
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
  readonly wasiLibcVersion: string
  readonly wasiLibcSource?: string
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function assertConfinedRegularFile(
  root: string,
  relPath: string,
): {
  readonly path: string
  readonly bytes: Buffer
} {
  const resolvedRoot = resolve(root)
  const fullPath = resolve(resolvedRoot, relPath)
  assert.ok(fullPath.startsWith(resolvedRoot + sep), `License text escapes root: ${relPath}`)
  assert.ok(existsSync(fullPath), `Missing license text: ${relPath}`)
  const stat = lstatSync(fullPath)
  assert.ok(stat.isFile(), `License text must be a regular file: ${relPath}`)
  const bytes = readFileSync(fullPath)
  assert.ok(bytes.byteLength > 0, `Empty license text: ${relPath}`)
  return { path: relPath, bytes }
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

function recordLicenseTexts(
  root: string,
  relPaths: readonly string[],
  registry: Map<string, LicenseTextRecord>,
): { readonly path: string; readonly sha256: string }[] {
  assert.ok(relPaths.length > 0, "Component must declare at least one license text path")
  const refs: { readonly path: string; readonly sha256: string }[] = []
  for (const relPath of relPaths.toSorted()) {
    const { bytes } = assertConfinedRegularFile(root, relPath)
    const digest = sha256Hex(bytes)
    registry.set(relPath, { path: relPath, bytes: bytes.byteLength, sha256: digest })
    refs.push({ path: relPath, sha256: digest })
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
      text: readFileSync(artifact.diskPath, "utf8"),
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
  return {
    name: "wasi-libc",
    version: options.wasiLibcVersion,
    role: SPDX_COMPONENT_ROLE.WASI_LIBC,
    source: options.wasiLibcSource ?? null,
    declaredSpdx: WASI_LIBC_SPDX,
    selectedBranches: evaluation.selectedBranches,
    effectiveSpdx: evaluation.effectiveSpdx,
    category: evaluation.category,
    licenseTexts: textRefs,
  }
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
    const metadata =
      graph.metadata ?? readCargoMetadata(graph.manifestRoot, graph.features, graph.manifestPath)
    const selected = selectedCargoPackages(metadata, graph.roots)
    for (const id of Array.from(selected.keys()).toSorted()) {
      if (seenIds.has(id)) continue
      seenIds.add(id)
      const pkg = selected.get(id)!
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
      const diskFiles = cargoLicenseFiles(pkg)
      const refs = diskFiles.toSorted().map((diskFile) => {
        const bytes = readFileSync(diskFile)
        const digest = sha256Hex(bytes)
        const logicalPath = `cargo/${pkgName}-${pkgVersion}/${diskFile.split("/").at(-1)}`
        licenseRegistry.set(logicalPath, {
          path: logicalPath,
          bytes: bytes.byteLength,
          sha256: digest,
        })
        return { path: logicalPath, sha256: digest }
      })
      components.push({
        name: pkgName,
        version: pkgVersion,
        role: SPDX_COMPONENT_ROLE.CARGO_DEPENDENCY,
        source: typeof pkg.source === "string" ? pkg.source : null,
        declaredSpdx: normalized,
        selectedBranches: evaluation.selectedBranches,
        effectiveSpdx: evaluation.effectiveSpdx,
        category: evaluation.category,
        licenseTexts: refs,
      })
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
    licenseTexts: recordLicenseTexts(
      options.admittedRoot,
      options.packageLicensePaths,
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
      licenseTexts: recordLicenseTexts(
        options.admittedRoot,
        upstream.licenseTextPaths,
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
