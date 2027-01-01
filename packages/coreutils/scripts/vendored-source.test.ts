import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import ls from "../vendor/uutils-ls/provenance.json" with { type: "json" }
import touch from "../vendor/uutils-touch/provenance.json" with { type: "json" }
import { packageRoot, workspaceRoot } from "./build-config.ts"

interface Provenance {
  readonly repository: string
  readonly revision: string
  readonly path: string
  readonly upstreamFiles: Readonly<Record<string, string>>
  readonly upstreamManifestSha256: string
  readonly files: Readonly<Record<string, string>>
}

const crates: readonly { readonly name: string; readonly provenance: Provenance }[] = [
  { name: "ls", provenance: ls },
  { name: "touch", provenance: touch },
]
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const isSource = (path: string) => path.startsWith("src/")

function cargoPackages() {
  const metadata = execFileSync(
    "cargo",
    [
      "metadata",
      "--offline",
      "--locked",
      "--format-version",
      "1",
      "--filter-platform",
      "wasm32-wasip1",
    ],
    { cwd: workspaceRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  )
  return (
    JSON.parse(metadata) as {
      packages: { name: string; source: string | null; manifest_path: string }[]
    }
  ).packages
}

/** The crate in the pinned uutils checkout, found through the git uucore the vendored one builds against. */
function upstreamCrate(name: string, vendored: string, provenance: Provenance): string {
  const packages = cargoPackages()
  const pin = `git+${provenance.repository}?rev=${provenance.revision}#${provenance.revision}`
  const uucore = packages.find((pkg) => pkg.name === "uucore" && pkg.source === pin)
  assert.ok(uucore, "The pinned git uucore is missing from Cargo metadata")
  const crate = packages.find((pkg) => pkg.name === `uu_${name}`)
  assert.equal(crate?.source, null, `uu_${name} must resolve to the vendored copy`)
  assert.equal(dirname(crate.manifest_path), vendored)
  return resolve(dirname(uucore.manifest_path), "../..", provenance.path)
}

for (const { name, provenance } of crates) {
  const vendored = resolve(packageRoot, `vendor/uutils-${name}`)

  test(`vendored ${name} files match their receipt`, () => {
    for (const [path, digest] of Object.entries(provenance.files))
      assert.equal(sha256(readFileSync(resolve(vendored, path))), digest, path)
  })

  test(`upstream ${name} at the pinned revision plus wasi.patch is the vendored source`, () => {
    const upstream = upstreamCrate(name, vendored, provenance)
    for (const [path, digest] of Object.entries(provenance.upstreamFiles))
      assert.equal(sha256(readFileSync(resolve(upstream, path))), digest, `upstream ${path}`)
    assert.equal(
      sha256(readFileSync(resolve(upstream, "Cargo.toml"))),
      provenance.upstreamManifestSha256,
    )
    const scratch = mkdtempSync(resolve(tmpdir(), `waffle-${name}-source-`))
    try {
      for (const path of Object.keys(provenance.upstreamFiles).filter(isSource)) {
        mkdirSync(dirname(resolve(scratch, path)), { recursive: true })
        writeFileSync(resolve(scratch, path), readFileSync(resolve(upstream, path)))
      }
      execFileSync("patch", ["-p1", "-s", "-i", resolve(vendored, "wasi.patch")], { cwd: scratch })
      for (const path of Object.keys(provenance.files).filter(isSource))
        assert.equal(
          sha256(readFileSync(resolve(scratch, path))),
          sha256(readFileSync(resolve(vendored, path))),
          `patched ${path}`,
        )
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}
