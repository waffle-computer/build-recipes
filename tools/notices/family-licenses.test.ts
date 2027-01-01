import { describe, expect, test } from "bun:test"
import assert from "node:assert/strict"
import { resolve } from "node:path"
import coreutils from "../../packages/coreutils/package.json" with { type: "json" }
import { deriveUpstreamsFromSourceLock, FAMILY_LICENSE_METADATA } from "../family-spec.ts"
import { FAMILY } from "../release-schema.ts"
import {
  compiledSourceNotices,
  familyUpstream,
  isCompiledFamily,
  readCompiledSources,
} from "./compiled-sources.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const LGPL_NAME = /GNU (?:Lesser|Library) General Public License/i
const LGPL_VERSION =
  /GNU (?:Lesser|Library) General Public License(?: as published by the Free Software Foundation)?[;,]? (?:either )?version (\d(?:\.\d)?)|version (\d(?:\.\d)?) of the GNU (?:Lesser|Library) General Public License/gi
/** Then the license lets everyone choose any published version, and the first "Lesser" one is 2.1. */
const LGPL_WITHOUT_VERSION = /under the terms of the GNU Lesser General Public License\. /i
const FIRST_LESSER_VERSION = "2.1"
const DECLARED_FOR: Readonly<Record<string, string>> = {
  "2": "LGPL-2.0-or-later",
  "2.0": "LGPL-2.0-or-later",
  "2.1": "LGPL-2.1-or-later",
  "3": "LGPL-3.0-or-later",
}

/** LGPL versions one notice names, whatever comment style wraps its lines. */
function namedVersions(notice: string): string[] {
  const text = notice.replace(/[\s/*#]+/g, " ")
  const versions = Array.from(
    text.matchAll(LGPL_VERSION),
    ([, after, before]) => after ?? before ?? "",
  )
  if (versions.length === 0 && LGPL_WITHOUT_VERSION.test(text)) return [FIRST_LESSER_VERSION]
  assert.ok(versions.length > 0 || !LGPL_NAME.test(text), `No LGPL version is read from: ${notice}`)
  return versions
}

function lgplLicenses(notices: string): string[] {
  const versions = notices.split(/^## /m).flatMap(namedVersions)
  return Array.from(new Set(versions.map((version) => DECLARED_FOR[version] ?? version)))
}

const FAMILIES = Object.values(FAMILY).filter(isCompiledFamily)

describe.each(FAMILIES)("licenses of the C files in %s", (family) => {
  test("every license file said to ship is one the package publishes", () => {
    const { packageLicenseFiles, extraLicenseFiles } = FAMILY_LICENSE_METADATA[family]
    const published = packageLicenseFiles
      .concat(extraLicenseFiles)
      .map(({ sourceRelative }) => sourceRelative)
    const { licenses } = readCompiledSources(familyUpstream(family))
    expect(published).toEqual(expect.arrayContaining(Object.values(licenses.shipped)))
  })

  test("the closure declares each LGPL version a compiled file is under", () => {
    const declared = deriveUpstreamsFromSourceLock(REPO_ROOT, family).flatMap(({ declaredSpdx }) =>
      declaredSpdx.split(/[\s()]+/),
    )
    const needed = lgplLicenses(compiledSourceNotices(familyUpstream(family)))
    for (const license of needed) expect(declared).toContain(license)
  })
})

test("finds the LGPL versions in wrapped comments", () => {
  const notices = `/* under the terms of the GNU Lesser General Public License as
 * published by the Free Software Foundation; either version 2.1 of the License */
# GNU Library General Public License, version 2
`
  expect(lgplLicenses(notices)).toEqual(["LGPL-2.1-or-later", "LGPL-2.0-or-later"])
  const reversed = "under version 2.1 of the GNU Lesser General Public License"
  expect(lgplLicenses(reversed)).toEqual(["LGPL-2.1-or-later"])
  const unversioned =
    " * under the terms of the\n * GNU Lesser General Public License.\n *\n * (based on list.h)"
  expect(lgplLicenses(unversioned)).toEqual(["LGPL-2.1-or-later"])
})

test("fails on a notice that names the LGPL in words it does not know", () => {
  const notices =
    "## one\n\nGNU Lesser General Public License, version 3\n\n## two\n\nthe GNU Lesser General Public License (v2.1)\n"
  expect(() => lgplLicenses(notices)).toThrow(/No LGPL version is read from: two/)
})

test("diffutils ships the LGPL 2.0 text for lib/arg-nonnull.h", () => {
  const [diffutils] = deriveUpstreamsFromSourceLock(REPO_ROOT, FAMILY.DIFFUTILS)
  const { declaredSpdx, extraLicenseFiles } = FAMILY_LICENSE_METADATA[FAMILY.DIFFUTILS]
  expect(declaredSpdx).toBe(`MIT AND ${diffutils?.declaredSpdx}`)
  const text = "diffutils-license-LICENSE.LGPL-2.0.txt"
  expect(extraLicenseFiles.map(({ publicFilename }) => publicFilename)).toContain(text)
  expect(diffutils?.licenseTextPaths).toContain(text)
})

test("libarchive declares the 7-Zip filters and the ISC code in its notices", () => {
  const [libarchive] = deriveUpstreamsFromSourceLock(REPO_ROOT, FAMILY.TAR)
  expect(libarchive?.declaredSpdx.split(/\s+/)).toEqual(expect.arrayContaining(["0BSD", "ISC"]))
  expect(libarchive?.licenseTextPaths).toContain("tar-NOTICES.txt")
})

test("ncurses binds both Berkeley notices in read_termcap.c to the clear license declaration", () => {
  const family = FAMILY.COREUTILS
  const upstream = familyUpstream(family)
  const ncurses = deriveUpstreamsFromSourceLock(REPO_ROOT, family).find(
    ({ name }) => name === upstream.name,
  )
  assert.ok(ncurses)
  expect(ncurses.declaredSpdx.split(" AND ")).toEqual(
    expect.arrayContaining(["BSD-3-Clause", "BSD-4-Clause-UC"]),
  )
  expect(ncurses.licenseTextPaths).toContain("coreutils-NOTICES.txt")
  expect(coreutils.license).toBe(`MIT AND ${ncurses.declaredSpdx}`)
  expect(FAMILY_LICENSE_METADATA[family].declaredSpdx).toBe(coreutils.license)
})
