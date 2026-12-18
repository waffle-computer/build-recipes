import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve, sep } from "node:path"
import { COPYLEFT_OPT_IN_FAMILIES } from "./release-schema.ts"
import {
  evaluateSpdxExpression,
  LICENSE_POLICY,
  normalizeUpstreamLicenseLabel,
  type LicensePolicy,
} from "./program-spdx.ts"

const repositoryRoot = resolve(import.meta.dirname, "..")

const SOURCE_LOCK_PATTERN = "packages/**/sources.lock.json"
/** The lock fields that hold a license expression. */
const LICENSE_FIELDS: ReadonlySet<string> = new Set([
  "license",
  "spdx",
  "spdxClosure",
  "selectedFrom",
])
/** Records the programs behavior was compared with, and names no license. */
const LOCKS_WITHOUT_LICENSES: ReadonlySet<string> = new Set([
  "packages/coreutils/sources.lock.json",
])

type LicenseEntry = { readonly field: string; readonly expression: string }

const copyleftLockPrefixes = COPYLEFT_OPT_IN_FAMILIES.map((family) => `packages/${family}/`)

function policyForLock(lockPath: string): LicensePolicy {
  return copyleftLockPrefixes.some((prefix) => lockPath.startsWith(prefix))
    ? LICENSE_POLICY.COPYLEFT_OPT_IN
    : LICENSE_POLICY.PERMISSIVE
}

/** Every license expression below a lock value, with the path of its field. */
function licenseEntries(value: unknown, path: string): LicenseEntry[] {
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => {
    const field = path === "" ? key : `${path}.${key}`
    if (!LICENSE_FIELDS.has(key)) return licenseEntries(child, field)
    if (typeof child !== "string") throw new Error(`${field} is not a license expression`)
    return [{ field, expression: child }]
  })
}

const lockPaths = Array.from(new Bun.Glob(SOURCE_LOCK_PATTERN).scanSync({ cwd: repositoryRoot }))
  .filter((path) => !path.split(sep).includes("node_modules"))
  .toSorted()

describe("the licenses in sources.lock.json", () => {
  test.each(lockPaths)("%s are permitted", (lockPath) => {
    const lock: unknown = JSON.parse(readFileSync(resolve(repositoryRoot, lockPath), "utf8"))
    const entries = licenseEntries(lock, "")
    expect(entries.length === 0).toBe(LOCKS_WITHOUT_LICENSES.has(lockPath))
    for (const { field, expression } of entries) {
      evaluateSpdxExpression(
        normalizeUpstreamLicenseLabel(expression),
        policyForLock(lockPath),
        `${lockPath} ${field}`,
      )
    }
  })
})

test("code under MIT or NCSA is taken under MIT", () => {
  const evaluated = evaluateSpdxExpression("NCSA OR MIT", LICENSE_POLICY.PERMISSIVE)
  expect(evaluated.selectedBranches).toEqual(["MIT"])
})
