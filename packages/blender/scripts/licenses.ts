import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  evaluateSpdxExpression,
  LICENSE_POLICY,
  type SpdxEvaluation,
} from "../../../tools/program-spdx.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { formatNoticeSections } from "../../../tools/notices/source-notices.ts"
import { libraryNoticesPath } from "../../../tools/notices/installed-notices.ts"
import {
  noticesForLibraries,
  BLENDER_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryClosure,
} from "../../../tools/static-libraries.ts"
import { packageRoot, readBlenderLock, repoRoot } from "./lock.ts"

export interface LicensedComponent {
  readonly name: string
  readonly spdx: string
}

interface GpuStackLock {
  readonly upstreams: Readonly<Record<string, { readonly license: string }>>
}

interface BlenderLicenseFields {
  readonly upstream: { readonly blender: { readonly spdx: string } }
  readonly wasiLibc: { readonly spdx: string }
}

/** CPython with its bundled HACL* (MIT) and expat (MIT); packages/python records the texts. */
const CPYTHON: LicensedComponent = { name: "cpython", spdx: "PSF-2.0 AND MIT" }
interface SdkLock {
  readonly webgpuHeaders: { readonly license: string }
  readonly waylandUpstreams: GpuStackLock["upstreams"]
}
const GPU_STACK_LOCKS = [
  "packages/wink/sources.lock.json",
  "packages/epoxy-wink/sources.lock.json",
] as const

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}

/** Everything linked into or shipped with Blender, with the license its own lock declares. */
export function blenderComponents(): readonly LicensedComponent[] {
  const own = readJson<BlenderLicenseFields>(resolve(packageRoot, "sources.lock.json"))
  const libraries = readStaticLibraryLock(repoRoot)
  const sdk = readJson<SdkLock>(resolve(repoRoot, "packages/webgpu-sdk/sources.lock.json"))
  const gpu = GPU_STACK_LOCKS.flatMap((path) =>
    Object.entries(readJson<GpuStackLock>(resolve(repoRoot, path)).upstreams),
  )
  return [
    { name: "blender", spdx: own.upstream.blender.spdx },
    { name: "wasi-libc", spdx: own.wasiLibc.spdx },
    CPYTHON,
    { name: "webgpu-headers", spdx: sdk.webgpuHeaders.license },
  ].concat(
    readBlenderLock().pythonPackages.map(({ name, spdx }) => ({ name, spdx })),
    gpu
      .concat(Object.entries(sdk.waylandUpstreams))
      .map(([name, pin]) => ({ name, spdx: pin.license })),
    staticLibraryClosure(libraries, BLENDER_STATIC_LIBRARIES).map((name) => ({
      name,
      spdx: libraries[name].spdx,
    })),
  )
}

/** The combined license of the linked program, under the family's copyleft opt-in. */
export function blenderLicenseClosure(): SpdxEvaluation {
  const expression = blenderComponents()
    .map((component) => `(${component.spdx})`)
    .join(" AND ")
  return evaluateSpdxExpression(expression, LICENSE_POLICY.COPYLEFT_OPT_IN, "blender")
}

/** The graphics libraries install their notices next to the archives. */
export function installedNotices(prefixes: readonly string[]): string[] {
  const notices = new Map<string, string>()
  for (const prefix of new Set(prefixes)) {
    const root = join(prefix, "share/licenses")
    const entries = readdirSync(root, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    )
    assert.ok(entries.length, `No notices under ${root}`)
    for (const { name } of entries) {
      const path = libraryNoticesPath(prefix, name)
      const text = readFileSync(path, "utf8").trimEnd()
      assert.ok(text && !notices.has(name), `Empty or duplicate notice: ${path}`)
      notices.set(name, text)
    }
  }
  return Array.from(notices.keys())
    .toSorted()
    .map((name) => notices.get(name)!)
}

export function blenderLibraryNotices(prefixes: readonly string[]): readonly string[] {
  const libraries = staticLibraryClosure(readStaticLibraryLock(repoRoot), BLENDER_STATIC_LIBRARIES)
  return installedNotices(prefixes).concat(noticesForLibraries(repoRoot, libraries))
}

/** A wheel may repeat a license also shipped by CPython. Keep its own provenance and exact bytes. */
export function wheelNotices(sitePackages: string): string {
  const sections = readBlenderLock().pythonPackages.flatMap(
    ({ name, version, archive, licenses, spdx }) =>
      licenses.map(({ path, sha256 }) => {
        const bytes = readFileSync(join(sitePackages, path))
        assert.equal(sha256Hex(bytes), sha256, `Wheel license digest mismatch: ${path}`)
        return {
          heading: `${name} ${version} / ${path}`,
          body: [
            `Wheel: ${archive.url}`,
            `Wheel SHA-256: ${archive.sha256}`,
            `SPDX: ${spdx}`,
            `License SHA-256: ${sha256}`,
            "",
            new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
          ].join("\n"),
        }
      }),
  )
  return formatNoticeSections(sections)
}
