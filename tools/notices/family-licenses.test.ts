import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { deriveUpstreamsFromSourceLock, FAMILY_LICENSE_METADATA } from "../family-spec.ts"
import { FAMILY } from "../release-schema.ts"
import {
  compiledSourceNotices,
  familyUpstream,
  isCompiledFamily,
  readCompiledSources,
} from "./compiled-sources.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const LGPL_VERSION =
  /GNU (?:Lesser|Library) General Public License(?: as published by the Free Software Foundation)?[;,]? (?:either )?version (\d(?:\.\d)?)/gi
/** LGPL-2.0-or-later code ships under the 2.1 text: no file here is under 2.0 alone. */
const DECLARED_FOR: Readonly<Record<string, string>> = {
  "2": "LGPL-2.1-or-later",
  "2.1": "LGPL-2.1-or-later",
  "3": "LGPL-3.0-or-later",
}

/** LGPL versions the notices name, whatever comment style wraps the lines. */
function lgplVersions(notices: string): string[] {
  const text = notices.replace(/[\s/*#]+/g, " ")
  return Array.from(new Set(Array.from(text.matchAll(LGPL_VERSION), ([, version = ""]) => version)))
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
    const needed = lgplVersions(compiledSourceNotices(familyUpstream(family)))
    for (const version of needed) expect(declared).toContain(DECLARED_FOR[version] ?? version)
  })
})

test("finds the LGPL versions in wrapped comments", () => {
  const notices = `/* under the terms of the GNU Lesser General Public License as
 * published by the Free Software Foundation; either version 2.1 of the License */
# GNU Library General Public License, version 2
`
  expect(lgplVersions(notices)).toEqual(["2.1", "2"])
})
