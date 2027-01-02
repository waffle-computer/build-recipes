import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { LINKED_LIBRARY, verifyLibraryNotices } from "../../../../tools/notices/library-notices.ts"
import { RUST_SDK_LIBRARY } from "../../../../tools/release-schema.ts"
import { pinnedOptimizer } from "../fold.ts"
import { mxc, openssl, upstream } from "../source.ts"
import { context, EDGES, PROGRAM, REPO, resolveGraph, type Context } from "./graph.ts"
import { GIT, libc, UPSTREAM } from "./inputs.ts"
import { checkDigest } from "./digest.ts"
import { checkInventory, inventory, requireEntries } from "./inventory.ts"

interface Package {
  name: string
  version: string
  manifest_path: string
  source: string | null
}

function manifests(input: Context) {
  // The platform and libc override must match the ones used for the two trees.
  const args = [
    "-Zjson-target-spec",
    "metadata",
    "--frozen",
    "--format-version=1",
    "--filter-platform",
    input.spec,
  ].concat(input.resolveOptions)
  const data = execFileSync(input.tools.cargo, args, {
    cwd: input.workspace,
    env: input.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  })
  const { packages } = JSON.parse(data) as { packages: Package[] }
  return new Map(packages.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]))
}

function compareGraph(input: Context, program: string) {
  const expected = inventory.programs[program]
  const target = resolveGraph(input, program, EDGES.target)
  const all = resolveGraph(input, program, EDGES.all)
  requireEntries(target.packages.keys(), inventory.crates)
  const ids = Array.from(target.packages.keys())
  ids.sort()
  assert.deepEqual(ids, expected.target, program)
  const build = Array.from(all.packages.keys()).filter((id) => !target.packages.has(id))
  build.sort()
  assert.deepEqual(build, expected.buildOnly, program)
  for (const [id, license] of all.packages)
    assert.equal(license, inventory.crates[id]?.declaredSpdx ?? inventory.buildOnly[id], id)
  assert.equal(target.featuresSha256, expected.featuresSha256, program)
  assert.equal(all.featuresSha256, expected.allFeaturesSha256, program)
  console.log(
    `${program} resolved ${target.packages.size} target and ${build.length} build-only packages`,
  )
}

// A local path replacement already has the patch. Compare the unmodified archive to the receipt.
function original(pkg: Package, sha256: string) {
  const name = pkg.name + "-" + pkg.version
  if (pkg.source) {
    checkDigest(join(REPO, "crates", name + ".crate"), sha256)
    return dirname(pkg.manifest_path)
  }
  const archive = join(REPO, UPSTREAM, sha256 + ".archive")
  checkDigest(archive, sha256)
  const directory = join(REPO, "original", name)
  mkdirSync(directory, { recursive: true })
  execFileSync("tar", ["--no-same-owner", "-xf", archive, "--strip-components=1", "-C", directory])
  return directory
}

function checkCrates(input: Context, packages: Map<string, Package>) {
  for (const [id, item] of Object.entries(inventory.crates)) {
    const pkg = packages.get(id)
    assert.ok(pkg, id)
    const dir = dirname(pkg.manifest_path)
    const source = item.archiveSha256 ? original(pkg, item.archiveSha256) : dir
    if (item.matchesRevision) checkMatch(source, item.matchesRevision.files)
    if (item.publicationRevision) {
      const vcs = JSON.parse(readFileSync(join(source, ".cargo_vcs_info.json"), "utf8"))
      assert.equal(vcs.git.sha1, item.publicationRevision, id)
    }
    if (item.gitRevision)
      assert.ok(
        pkg.source?.endsWith("#" + item.gitRevision) ??
          (item.gitRevision === mxc.commit && pkg.name === mxc.name),
        id,
      )
    for (const text of item.licenseTexts) {
      if (!text.sourcePath) continue
      const base = text.sourcePath === "../LICENSE" ? input.workspace : dir
      checkDigest(join(base, text.sourcePath), text.sha256)
    }
  }
}

function checkMatch(dir: string, files: Record<string, string>) {
  for (const [path, digest] of Object.entries(files)) checkDigest(join(dir, path), digest)
}

function checkGit() {
  for (const [name, digest] of Object.entries(inventory.gitChecksums)) {
    const dir = join(REPO, GIT, name)
    const path = join(dir, ".cargo-checksum.json")
    checkDigest(path, digest)
    checkMatch(dir, JSON.parse(readFileSync(path, "utf8")).files)
  }
}

function checkNative(packages: Map<string, Package>, opensslRoot: string) {
  for (const item of Object.values(inventory.native)) {
    if (!item.via) continue
    const pkg = packages.get(item.via)
    assert.ok(pkg, item.via)
    const dir = item === inventory.native.OpenSSL ? opensslRoot : dirname(pkg.manifest_path)
    for (const text of item.licenseTexts) {
      const path = text.archivePath ?? text.sourcePath
      if (path) checkDigest(join(dir, path), text.sourceSha256 ?? text.sha256)
    }
  }
  assert.equal(inventory.native["wasi-libc"].version, libc.tag)
  assert.equal(inventory.native["rust-std"].version, RUST_SDK_LIBRARY.version)
  assert.equal(inventory.native.OpenSSL.archiveSha256, openssl.archive.sha256)
}

pinnedOptimizer()
checkGit()
const input = await context(true)
const blocked = checkInventory(input.workspace)
const packages = manifests(input)
for (const name of Object.values(PROGRAM)) compareGraph(input, name)
checkCrates(input, packages)
checkNative(packages, input.opensslRoot)
verifyLibraryNotices(LINKED_LIBRARY.RUST_SDK_STD, input.library)
verifyLibraryNotices(LINKED_LIBRARY.WASI_LIBC, join(REPO, "wasi-libc"))
console.log(`Verified Codex ${upstream.version} sources and dependency graphs offline`)
for (const entry of blocked) console.warn("Release policy does not admit " + entry)
