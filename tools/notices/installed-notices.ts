import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { evaluateSpdxExpression, LICENSE_POLICY } from "../program-spdx.ts"
import { distinctNoticeSections, noticeComments, readSourceText } from "./compiled-notices.ts"
import { formatNoticeSections, type NoticeSection } from "./source-notices.ts"

/** Code that decides what an installed notices file says. */
const NOTICE_TOOL_FILES = [
  "compiled-notices.ts",
  "installed-notices.ts",
  "ninja-sources.ts",
  "source-notices.ts",
] as const

/** Where a library installs its notices: `<prefix>/share/licenses/<library>/NOTICES.txt`. */
export function libraryNoticesPath(prefixDir: string, library: string): string {
  return join(prefixDir, "share/licenses", library, "NOTICES.txt")
}

export function installLibraryNotices(
  prefixDir: string,
  library: string,
  sections: readonly NoticeSection[],
): void {
  assert.ok(sections.length > 0, `${library} has no notices to install`)
  const path = libraryNoticesPath(prefixDir, library)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, formatNoticeSections(sections))
}

/** A whole license file that applies to a library: the recipe package's own, or the runtime's. */
export function licenseFileSection(name: string, path: string): NoticeSection {
  return { heading: `${name} / ${basename(path)}`, body: readFileSync(path, "utf8") }
}

export interface PinnedLicense {
  readonly path: string
  readonly sha256: string
}

/** An upstream's license files, which must be the ones its lock pins. */
export function pinnedLicenseSections(
  name: string,
  root: string,
  licenses: readonly PinnedLicense[],
): NoticeSection[] {
  return licenses.map(({ path, sha256 }) => {
    const bytes = readFileSync(join(root, path))
    const actual = createHash("sha256").update(bytes).digest("hex")
    assert.equal(actual, sha256, `License text of ${name} changed: ${path}`)
    return { heading: `${name} / ${path}`, body: bytes.toString("utf8") }
  })
}

const SPDX_TAG = /SPDX-License-Identifier:[ \t]*([A-Za-z0-9.+() -]*[A-Za-z0-9.+)])/g

function permittedLicenses(expression: string, context: string): readonly string[] {
  return evaluateSpdxExpression(expression, LICENSE_POLICY.PERMISSIVE, context).selectedBranches
}

function assertDeclaredLicenses(
  declared: ReadonlySet<string>,
  context: string,
  notice: string,
): void {
  const ids = Array.from(notice.matchAll(SPDX_TAG)).flatMap(([, expression = ""]) =>
    permittedLicenses(expression, context),
  )
  for (const id of ids) {
    assert.ok(declared.has(id), `${context} is ${id}, which its lock does not declare`)
  }
}

export interface BuiltLibrary {
  readonly name: string
  /** SPDX expression the package's lock declares for this upstream. */
  readonly license: string
  /** Source tree first, then any directory of generated files. Files outside them are ignored. */
  readonly roots: readonly string[]
  /** Absolute paths of the files the library was built from. */
  readonly files: readonly string[]
}

/** Every distinct notice in the files a library was built from. */
export function builtLibraryNotices({
  name,
  license,
  roots,
  files,
}: BuiltLibrary): NoticeSection[] {
  const declared = new Set(permittedLicenses(license, name))
  const sections = roots.flatMap((root) => {
    const paths = files
      .filter((file) => file.startsWith(`${root}/`))
      .map((file) => relative(root, file))
    for (const path of paths) {
      for (const notice of noticeComments(path, readSourceText(join(root, path)))) {
        assertDeclaredLicenses(declared, `${name} / ${path}`, notice)
      }
    }
    return distinctNoticeSections(name, root, paths)
  })
  assert.ok(sections.length > 0, `No notices found in the sources of ${name}`)
  return sections
}

/** Digest of the notice code, for the build keys of libraries that install a notices file. */
export function noticeToolDigest(): string {
  const hash = createHash("sha256")
  for (const file of NOTICE_TOOL_FILES) hash.update(readFileSync(join(import.meta.dirname, file)))
  return hash.digest("hex")
}
