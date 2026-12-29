import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
  evaluateSpdxExpression,
  LICENSE_POLICY,
  type SpdxEvaluation,
} from "../../../tools/program-spdx.ts"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { formatNoticeSections } from "../../../tools/notices/source-notices.ts"
import { libraryNoticesPath } from "../../../tools/notices/installed-notices.ts"
import {
  blenderComponentDeclarations,
  blenderComponents,
  type BlenderComponentDeclaration,
} from "../../../tools/notices/blender.ts"
import {
  noticesForLibraries,
  BLENDER_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryClosure,
} from "../../../tools/static-libraries.ts"
import { readBlenderLock, repoRoot } from "./lock.ts"

export { blenderComponentDeclarations, blenderComponents, type BlenderComponentDeclaration }

/** The combined license of the program and its resources under the family's copyleft opt-in. */
export function blenderLicenseClosure(root: string = repoRoot): SpdxEvaluation {
  const expression = blenderComponents(root)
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
  const names = Array.from(notices.keys())
  names.sort()
  return names.map((name) => notices.get(name)!)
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
