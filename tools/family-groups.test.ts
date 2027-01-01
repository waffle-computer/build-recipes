import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, test } from "bun:test"
import { deriveUpstreamsFromSourceLock } from "./family-spec.ts"
import {
  combineEffectiveSpdx,
  evaluateSpdxExpression,
  LICENSE_POLICY,
  normalizeUpstreamLicenseLabel,
} from "./program-spdx.ts"
import { BASE_FAMILIES, SHELL_FAMILIES, type CanonicalFamily } from "./release-schema.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const readme = readFileSync(resolve(REPO_ROOT, "README.md"), "utf8")

/** The licenses of the upstream code that a family's source lock pins. */
function upstreamLicense(family: CanonicalFamily): string {
  const branches = deriveUpstreamsFromSourceLock(REPO_ROOT, family).flatMap((upstream) => {
    const expression = normalizeUpstreamLicenseLabel(upstream.declaredSpdx)
    return evaluateSpdxExpression(expression, LICENSE_POLICY.COPYLEFT_OPT_IN, upstream.name)
      .selectedBranches
  })
  return combineEffectiveSpdx(branches)
}

test("the README lists the shell group of the catalog with its licenses", () => {
  const section = readme.split("\n## Program groups\n")[1]!.split("\n## ")[0]!
  const rows = Array.from(section.matchAll(/^\| `([^`]+)` \| ([^|]+) \|$/gm), (match) => [
    match[1],
    match[2]!.trim(),
  ])
  expect(rows).toEqual(SHELL_FAMILIES.map((family) => [family, upstreamLicense(family)]))
})

test("the README names the base group of the catalog", () => {
  const last = BASE_FAMILIES.at(-1)!
  const names = `${BASE_FAMILIES.slice(0, -1).join(", ")} and ${last}`
  expect(readme).toContain(`- \`baseFamilies\`: ${names}. `)
})
