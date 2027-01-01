import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, test } from "bun:test"
import { deriveUpstreamsFromSourceLock } from "./family-spec.ts"
import {
  combineEffectiveSpdx,
  evaluateSpdxExpression,
  LICENSE_POLICY,
  normalizeUpstreamLicenseLabel,
  type LicensePolicy,
} from "./program-spdx.ts"
import {
  BASE_FAMILIES,
  COPYLEFT_OPT_IN_FAMILIES,
  SHELL_FAMILIES,
  type CanonicalFamily,
} from "./release-schema.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const readme = readFileSync(resolve(REPO_ROOT, "README.md"), "utf8")

/** The licenses of the upstream code that a family's source lock pins. Throws when the policy forbids one. */
function upstreamLicense(family: CanonicalFamily, policy: LicensePolicy): string {
  const branches = deriveUpstreamsFromSourceLock(REPO_ROOT, family).flatMap((upstream) => {
    const expression = normalizeUpstreamLicenseLabel(upstream.declaredSpdx)
    return evaluateSpdxExpression(expression, policy, upstream.name).selectedBranches
  })
  return combineEffectiveSpdx(branches)
}

test("the README lists the shell group of the catalog with its licenses", () => {
  const section = readme.split("\n## Program groups\n")[1]!.split("\n## ")[0]!
  const rows = Array.from(section.matchAll(/^\| `([^`]+)` \| ([^|]+) \|$/gm), (match) => [
    match[1],
    match[2]!.trim(),
  ])
  const { COPYLEFT_OPT_IN } = LICENSE_POLICY
  expect(rows).toEqual(
    SHELL_FAMILIES.map((family) => [family, upstreamLicense(family, COPYLEFT_OPT_IN)]),
  )
})

for (const family of BASE_FAMILIES) {
  test(`${family} can be in the base group: all its upstream licenses are permissive`, () => {
    expect(COPYLEFT_OPT_IN_FAMILIES).not.toContain(family)
    expect(() => upstreamLicense(family, LICENSE_POLICY.PERMISSIVE)).not.toThrow()
  })
}

test("the README names the base group of the catalog", () => {
  const last = BASE_FAMILIES.at(-1)!
  const names = `${BASE_FAMILIES.slice(0, -1).join(", ")} and ${last}`
  expect(readme).toContain(`- \`baseFamilies\`: ${names}. `)
})
