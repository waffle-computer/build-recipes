import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"

const PINNED_CRATE_LICENSES = [
  "fluent-langneg-0.13.1",
  "intl_pluralrules-7.0.2",
  "base64-simd-0.8.0",
  "vsimd-0.8.0",
  "blake2b_simd-1.0.5",
] as const

const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|notice|unlicense)([._-]|$)/i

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

export function cargoLicenseFiles(pkg: Record<string, unknown>): string[] {
  const directory = dirname(text(pkg.manifest_path))
  const names = readdirSync(directory)
    .filter((entry) => LICENSE_FILE_PATTERN.test(entry))
    .toSorted()
  const files = names.map((entry) => resolve(directory, entry))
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

export function cargoNoticeSectionHeading(
  pkgName: string,
  pkgVersion: string,
  fileName: string,
): string {
  return `${pkgName} ${pkgVersion} / ${fileName}`
}

function formatPackageNoticeSection(pkg: Record<string, unknown>): string {
  const files = cargoLicenseFiles(pkg)
  return files
    .map(
      (path) =>
        `## ${cargoNoticeSectionHeading(text(pkg.name), text(pkg.version), path.split("/").at(-1) ?? path)}\n\n${readFileSync(path, "utf8")}\n`,
    )
    .join("\n")
}

function formatNotices(packages: ReadonlyMap<string, Record<string, unknown>>): string {
  return Array.from(packages.keys())
    .toSorted()
    .map((id) => formatPackageNoticeSection(packages.get(id)!))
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

const wasiLibcLicenses = new URL("./licenses/wasi-libc/", import.meta.url)

export function wasiLibcLicenseTexts(): { readonly sourcePath: string; readonly text: string }[] {
  const metadata = record(
    JSON.parse(readFileSync(new URL("wasi-libc.json", wasiLibcLicenses), "utf8")),
  )
  return Object.entries(record(metadata.files)).map(([entryName, value]) => {
    const entry = record(value)
    const bytes = readFileSync(new URL(entryName, wasiLibcLicenses))
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      text(entry.sha256),
      `wasi-libc license bytes: ${entryName}`,
    )
    return { sourcePath: text(entry.sourcePath), text: bytes.toString("utf8") }
  })
}

export function wasiLibcNoticePaths(
  notices: readonly { readonly path: string; readonly text: string }[],
  context: string,
): string[] {
  const ordered = notices.toSorted((a, b) => a.path.localeCompare(b.path))
  const paths = new Set<string>()
  const missing: string[] = []
  for (const { sourcePath, text: requiredText } of wasiLibcLicenseTexts()) {
    const notice = ordered.find((candidate) => candidate.text.includes(requiredText))
    if (!notice) {
      missing.push(sourcePath)
      continue
    }
    paths.add(notice.path)
  }
  assert.equal(missing.length, 0, `${context} lacks the wasi-libc notice for: ${missing.join(" ")}`)
  return Array.from(paths).toSorted((a, b) => a.localeCompare(b))
}

export function wasiLibcNotices(): string {
  return wasiLibcLicenseTexts()
    .map(({ sourcePath, text: content }) => `## wasi-libc / ${sourcePath}\n\n${content}\n`)
    .join("\n")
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
      wasiLibcNotices(),
    ].join("\n"),
  )
}
