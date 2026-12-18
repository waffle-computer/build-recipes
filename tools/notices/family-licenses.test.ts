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
const LGPL_HEADER = /GNU (Lesser|Library) General Public License/i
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

  test("the closure declares the LGPL when a compiled file is under it", () => {
    if (!LGPL_HEADER.test(compiledSourceNotices(familyUpstream(family)))) return
    const declared = deriveUpstreamsFromSourceLock(REPO_ROOT, family).map(
      (entry) => entry.declaredSpdx,
    )
    expect(declared.join(" ")).toContain("LGPL-")
  })
})
