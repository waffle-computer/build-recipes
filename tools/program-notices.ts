import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  type Dirent,
} from "node:fs"
import { basename, dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import {
  formatNoticeSections,
  parseLineRange,
  parseSourceNotices,
  sourceNoticeSections,
  verifiedNoticeBytes,
  type NoticeSection,
  type SourceNotice,
} from "./source-notices.ts"
import crateSourceNotices from "./licenses/crate-sources.json" with { type: "json" }

const PINNED_CRATE_LICENSES = [
  "fluent-langneg-0.13.1",
  "intl_pluralrules-7.0.2",
  "base64-simd-0.8.0",
  "vsimd-0.8.0",
  "blake2b_simd-1.0.5",
] as const

/** Legal texts by name. A source file such as `license.rs` is code, not a notice. */
const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|copyright|notice|unlicense)([._-](?!rs$)|$)/i
const CARGO_MANIFEST = "Cargo.toml"

/** Files carrying license or notice text in a family's logical artifact tree. */
export const noticeFile = /(?:^|\/)(?:[^/]*NOTICES?[^/]*|licenses\/[^/]+\.txt)$/i

/** A WebAssembly module, whatever the case of its extension. */
export const wasmFile = /\.wasm$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value))
  return value
}

function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value))
  return value
}

function text(value: unknown): string {
  assert.ok(typeof value === "string")
  return value
}

function pinnedLicense(pkg: Record<string, unknown>, directory: string): string | undefined {
  const identity = `${text(pkg.name)}-${text(pkg.version)}`
  if (!(PINNED_CRATE_LICENSES as readonly string[]).includes(identity)) return undefined
  const receipt = record(
    JSON.parse(readFileSync(new URL(`./licenses/${identity}.json`, import.meta.url), "utf8")),
  )
  const vcs = record(JSON.parse(readFileSync(resolve(directory, ".cargo_vcs_info.json"), "utf8")))
  assert.equal(record(vcs.git).sha1, receipt.revision, "Pinned dependency license source revision")
  const path = new URL(`./licenses/${text(receipt.file)}`, import.meta.url)
  const bytes = readFileSync(path)
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    receipt.sha256,
    "Pinned dependency license bytes",
  )
  return fileURLToPath(path)
}

/** Whether a directory inside a crate can hold that crate's own files. */
function belongsToCrate(directory: string, entry: Dirent): boolean {
  if (!entry.isDirectory() || entry.name.startsWith(".")) return false
  return !existsSync(resolve(directory, entry.name, CARGO_MANIFEST))
}

function licenseFilesUnder(directory: string, nested: boolean): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    if (nested && belongsToCrate(directory, entry)) return licenseFilesUnder(path, nested)
    return LICENSE_FILE_PATTERN.test(entry.name) && !entry.isDirectory() ? [path] : []
  })
}

export function cargoLicenseFiles(pkg: Record<string, unknown>): string[] {
  const directory = dirname(text(pkg.manifest_path))
  // A downloaded crate can bundle third-party code with a license of its own in a subdirectory.
  // A local package's directory also holds build output, so only its root counts.
  const files = licenseFilesUnder(directory, pkg.source !== null).toSorted()
  if (typeof pkg.license_file === "string") files.push(resolve(directory, pkg.license_file))
  if (files.length > 0) return Array.from(new Set(files))
  const pinned = pinnedLicense(pkg, directory)
  if (pinned) return [pinned]
  assert.ok(
    pkg.source === null || (typeof pkg.source === "string" && pkg.source.startsWith("git+")),
    `Missing license text for ${text(pkg.name)} ${text(pkg.version)}`,
  )
  for (let parent = dirname(directory); parent !== dirname(parent); parent = dirname(parent)) {
    if (existsSync(resolve(parent, "LICENSE"))) return [resolve(parent, "LICENSE")]
    if (existsSync(resolve(parent, "Cargo.lock"))) break
  }
  throw new Error(`Missing license text for ${text(pkg.name)} ${text(pkg.version)}`)
}

function productionDependencies(node: Record<string, unknown>): string[] {
  return array(node.deps)
    .map(record)
    .filter((dep) =>
      array(dep.dep_kinds)
        .map(record)
        .some((kind) => kind.kind === null || kind.kind === "build"),
    )
    .map((dep) => text(dep.pkg))
}

/** Follow only the locked production/build edges of the selected family roots. */
export function selectedCargoPackages(
  metadata: unknown,
  roots: readonly string[],
): Map<string, Record<string, unknown>> {
  const source = record(metadata)
  const packages = array(source.packages).map(record)
  const nodes = array(record(source.resolve).nodes).map(record)
  const byId = new Map(packages.map((pkg) => [text(pkg.id), pkg]))
  const graph = new Map(nodes.map((node) => [text(node.id), node]))
  const queue = packages.filter((pkg) => roots.includes(text(pkg.name))).map((pkg) => text(pkg.id))
  for (const root of roots) {
    assert.ok(
      packages.some((pkg) => pkg.name === root),
      `Missing family root: ${root}`,
    )
  }
  const selected = new Map<string, Record<string, unknown>>()
  for (const id of queue) {
    if (selected.has(id)) continue
    const pkg = byId.get(id)
    assert.ok(pkg, `Missing dependency package: ${id}`)
    selected.set(id, pkg)
    const node = graph.get(id)
    assert.ok(node, `Missing dependency node: ${id}`)
    queue.push(...productionDependencies(node))
  }
  return selected
}

/** Notices that a crate carries only in its source files, not in a license file. */
function crateSourceNoticePins(name: string): SourceNotice[] {
  const pins: Record<string, unknown> = crateSourceNotices
  return Object.hasOwn(pins, name) ? parseSourceNotices(pins[name], name) : []
}

function licenseFileLabel(directory: string, path: string): string {
  const inside = relative(directory, path)
  return inside.startsWith("..") ? basename(path) : inside
}

/** Every notice a program linking this crate must carry. */
export function cargoNoticeSections(pkg: Record<string, unknown>): NoticeSection[] {
  const name = text(pkg.name)
  const label = `${name} ${text(pkg.version)}`
  const directory = dirname(text(pkg.manifest_path))
  return cargoLicenseFiles(pkg)
    .map((path) => ({
      heading: `${label} / ${licenseFileLabel(directory, path)}`,
      body: readFileSync(path, "utf8"),
    }))
    .concat(sourceNoticeSections(label, directory, crateSourceNoticePins(name)))
}

function formatNotices(packages: ReadonlyMap<string, Record<string, unknown>>): string {
  return Array.from(packages.keys())
    .toSorted()
    .map((id) => formatNoticeSections(cargoNoticeSections(packages.get(id)!)))
    .join("\n")
}

export function rustDependencyNotices(metadata: unknown, roots: readonly string[]): string {
  return formatNotices(selectedCargoPackages(metadata, roots))
}

export function readCargoMetadata(
  root: string,
  features?: string,
  manifest?: string,
  target: WasiTarget = wasiTarget,
  noDefaultFeatures = false,
): unknown {
  const args = [
    "metadata",
    "--offline",
    "--locked",
    "--format-version",
    "1",
    "--filter-platform",
    target,
  ]
  if (noDefaultFeatures) args.push("--no-default-features")
  if (features) args.push("--features", features)
  if (manifest) args.push("--manifest-path", manifest)
  return JSON.parse(
    execFileSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }),
  )
}

/**
 * Libraries compiled into programs outside their Cargo or recipe dependency graphs. Their notices
 * are tracked under tools/licenses/<name>, listed with their digests in <name>.json.
 */
const LINKED_LIBRARY = {
  WASI_LIBC: "wasi-libc",
  RUST_STD: "rust-std",
} as const
type LinkedLibrary = (typeof LINKED_LIBRARY)[keyof typeof LINKED_LIBRARY]

export interface LinkedLibraryNotice extends SourceNotice {
  readonly text: string
}

function readLinkedLibraryPin(library: LinkedLibrary): Record<string, unknown> {
  const path = new URL(`./licenses/${library}/${library}.json`, import.meta.url)
  return record(JSON.parse(readFileSync(path, "utf8")))
}

function linkedLibraryNotices(library: LinkedLibrary): LinkedLibraryNotice[] {
  return Object.entries(record(readLinkedLibraryPin(library).files)).map(([entryName, value]) => {
    const entry = record(value)
    const bytes = readFileSync(new URL(`./licenses/${library}/${entryName}`, import.meta.url))
    const sha256 = text(entry.sha256)
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      sha256,
      `${library} license bytes: ${entryName}`,
    )
    const notice = { path: text(entry.sourcePath), sha256, text: bytes.toString("utf8") }
    if (entry.lines === undefined) return notice
    return { ...notice, lines: parseLineRange(entry.lines, `${library} ${entryName} lines`) }
  })
}

function formatLinkedLibraryNotices(library: LinkedLibrary): string {
  return formatNoticeSections(
    linkedLibraryNotices(library).map(({ path, text: body }) => ({
      heading: `${library} / ${path}`,
      body,
    })),
  )
}

function linkedLibraryNoticePaths(
  library: LinkedLibrary,
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  const ordered = notices.toSorted((a, b) => a.path.localeCompare(b.path))
  const paths = new Set<string>()
  const missing: string[] = []
  for (const { path, text: requiredText } of linkedLibraryNotices(library)) {
    const notice = ordered.find((candidate) => candidate.text.includes(requiredText))
    if (!notice) {
      missing.push(path)
      continue
    }
    paths.add(notice.path)
  }
  assert.equal(
    missing.length,
    0,
    `${context} lacks the ${library} notice for: ${missing.join(" ")}`,
  )
  return Array.from(paths).toSorted((a, b) => a.localeCompare(b))
}

export function wasiLibcLicenseTexts(): readonly LinkedLibraryNotice[] {
  return linkedLibraryNotices(LINKED_LIBRARY.WASI_LIBC)
}

export function wasiLibcNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(LINKED_LIBRARY.WASI_LIBC, notices, context)
}

export function wasiLibcNotices(): string {
  return formatLinkedLibraryNotices(LINKED_LIBRARY.WASI_LIBC)
}

/** Check every tracked wasi-libc notice against the source the linked sysroot was built from. */
export function verifyWasiLibcNotices(readSource: (path: string) => Buffer): void {
  for (const notice of wasiLibcLicenseTexts()) {
    verifiedNoticeBytes(readSource(notice.path), notice, LINKED_LIBRARY.WASI_LIBC)
  }
}

/** The Rust release whose standard-library notices are tracked. */
export function rustStdVersion(): string {
  return text(readLinkedLibraryPin(LINKED_LIBRARY.RUST_STD).version)
}

export function rustStdLicenseTexts(): readonly LinkedLibraryNotice[] {
  return linkedLibraryNotices(LINKED_LIBRARY.RUST_STD)
}

export function rustStdNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  return linkedLibraryNoticePaths(LINKED_LIBRARY.RUST_STD, notices, context)
}

/** Notices of the precompiled Rust standard library, which no Cargo dependency graph lists. */
export function rustStdNotices(): string {
  return formatLinkedLibraryNotices(LINKED_LIBRARY.RUST_STD)
}

function mergeTargetCargoPackages(
  selected: Map<string, Record<string, unknown>>,
  root: string,
  packages: readonly string[],
  targets: readonly WasiTarget[],
  features?: string,
  manifest?: string,
): void {
  for (const target of targets) {
    const metadata = readCargoMetadata(root, features, manifest, target)
    for (const [id, pkg] of selectedCargoPackages(metadata, packages)) {
      selected.set(id, pkg)
    }
  }
}

export function generateRustNotices(options: {
  readonly root: string
  readonly packages: readonly string[]
  readonly features?: string
  readonly targets: readonly WasiTarget[]
  readonly prefix?: string
  readonly outputRelativePath?: string
  readonly isolated?: readonly {
    readonly manifest: string
    readonly packages: readonly string[]
    readonly targets?: readonly WasiTarget[]
  }[]
}): void {
  assert.ok(options.targets.length > 0, "generateRustNotices requires at least one WASI target")
  const selected = new Map<string, Record<string, unknown>>()
  mergeTargetCargoPackages(
    selected,
    options.root,
    options.packages,
    options.targets,
    options.features,
  )
  for (const workspace of options.isolated ?? []) {
    if (workspace.targets !== undefined) {
      assert.ok(
        workspace.targets.length > 0,
        `Isolated workspace ${workspace.manifest} must specify at least one WASI target`,
      )
    }
    const workspaceTargets = workspace.targets ?? options.targets
    mergeTargetCargoPackages(
      selected,
      options.root,
      workspace.packages,
      workspaceTargets,
      undefined,
      workspace.manifest,
    )
  }
  const output = resolve(options.root, options.outputRelativePath ?? "dist/THIRD_PARTY_NOTICES.txt")
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(
    output,
    [
      (options.prefix ?? "# Third-party notices\n\n") + formatNotices(selected),
      rustStdNotices(),
      wasiLibcNotices(),
    ].join("\n"),
  )
}
