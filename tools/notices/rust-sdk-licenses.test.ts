import { afterAll, beforeAll, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  deriveUpstreamsFromSourceLock,
  FAMILY_LICENSE_METADATA,
  licenseFileSourcePath,
} from "../family-spec.ts"
import { collectFamilySpdxClosure, SPDX_COMPONENT_ROLE } from "../program-license-closure.ts"
import { rustDependencyNotices } from "../program-notices.ts"
import { FAMILY, WASI_TARGETS } from "../release-schema.ts"
import { RUST_SDK_LIBRARY } from "../rust-sdk-library.ts"
import { sha256Hex } from "../runtime-bootstrap.ts"
import { rustSdkStdNotices, rustStdNotices, wasiLibcNotices } from "./library-notices.ts"

const repoRoot = resolve(import.meta.dirname, "../..")
const family = FAMILY.XAN
const { declaredSpdx, packageLicenseFiles, extraLicenseFiles } = FAMILY_LICENSE_METADATA[family]
let root = ""

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rust-sdk-licenses-"))
  for (const file of packageLicenseFiles.concat(extraLicenseFiles))
    copyFileSync(licenseFileSourcePath(repoRoot, family, file), join(root, file.publicFilename))
  writeFileSync(join(root, "xan.wasm"), "")
  mkdirSync(join(root, "crates/namedlock"), { recursive: true })
  writeFileSync(join(root, "crates/namedlock/LICENSE"), "namedlock's license")
  writeFileSync(join(root, "crates/LICENSE"), "xan's license")
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

const crate = (name: string, license: string, manifest: string) => ({
  id: name,
  name,
  version: "1.0.0",
  license,
  source: null,
  manifest_path: join(root, "crates", manifest),
})

function metadata() {
  const edge = { pkg: "namedlock", dep_kinds: [{ kind: null }] }
  return {
    packages: [
      crate("xan", "Unlicense OR MIT", "Cargo.toml"),
      crate("namedlock", "GPL-2.0-or-later", "namedlock/Cargo.toml"),
    ],
    resolve: {
      nodes: [
        { id: "xan", deps: [edge] },
        { id: "namedlock", deps: [] },
      ],
    },
  }
}

function closure(standardLibrary: string) {
  const crates = metadata()
  const texts = [rustDependencyNotices(crates, [family]), standardLibrary, wasiLibcNotices()]
  writeFileSync(join(root, "xan-NOTICES.txt"), texts.join("\n"))
  const published = packageLicenseFiles.concat(extraLicenseFiles).map((file) => file.publicFilename)
  return collectFamilySpdxClosure({
    family,
    packageName: family,
    packageVersion: "0.0.0",
    declaredSpdx,
    packageLicensePaths: packageLicenseFiles.map(({ publicFilename }) => publicFilename),
    admittedRoot: root,
    artifacts: ["xan.wasm", "xan-NOTICES.txt"].concat(published).map((path) => {
      const bytes = readFileSync(join(root, path))
      return { path, bytes: bytes.byteLength, sha256: sha256Hex(bytes) }
    }),
    upstreams: deriveUpstreamsFromSourceLock(repoRoot, family),
    cargoGraphs: [
      {
        manifestRoot: root,
        roots: [family],
        metadataByTarget: new Map([[WASI_TARGETS.wasip1Threads, crates]]),
      },
    ],
  })
}

test("xan is under the GPL 3 as a whole, and its own code stays under upstream's licenses", () => {
  const { components, declaredSpdx: declared, licenseTexts } = closure(rustSdkStdNotices())
  const texts = (role: string) =>
    components
      .filter((component) => component.role === role)
      .map(({ declaredSpdx: license, licenseTexts: files }) => [
        license,
        files.map(({ path }) => path),
      ])
  expect(declared).toBe("GPL-3.0-or-later")
  expect(texts(SPDX_COMPONENT_ROLE.PACKAGE)).toEqual([
    ["GPL-3.0-or-later", ["xan-license-GPL-3.0.txt"]],
  ])
  expect(texts(SPDX_COMPONENT_ROLE.UPSTREAM)).toEqual([
    ["Unlicense OR MIT", ["xan-NOTICES.txt", "xan-license-MIT.txt", "xan-license-UNLICENSE.txt"]],
  ])
  expect(licenseTexts.map(({ path }) => path)).toContain("xan-license-GPL-3.0.txt")
})

test("a program of the Rust SDK names the standard library that the SDK builds", () => {
  const { components } = closure(rustSdkStdNotices())
  const library = components.find(({ role }) => role === SPDX_COMPONENT_ROLE.RUST_STD)
  expect(library).toMatchObject({
    version: RUST_SDK_LIBRARY.version,
    source: RUST_SDK_LIBRARY.archive.url,
  })
  expect(() => closure(rustStdNotices())).toThrow(/lacks the rust-sdk-std notice/)
})
