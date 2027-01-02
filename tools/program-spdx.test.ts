import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve, sep } from "node:path"
import { blenderLicenseClosure } from "./notices/blender.ts"
import { COPYLEFT_OPT_IN_FAMILIES } from "./release-schema.ts"
import {
  evaluateSpdxExpression,
  LICENSE_POLICY,
  normalizeUpstreamLicenseLabel,
  PERMISSIVE_SPDX_ALLOWLIST,
  type LicensePolicy,
} from "./program-spdx.ts"
import {
  COPYLEFT_STATIC_LIBRARIES,
  STATIC_LIBRARY,
  STATIC_LIBS_LOCK_PATH,
} from "./static-libraries.ts"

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

/** Where copyleft is opted in to, as prefixes of `<lock path> <field>`. */
const copyleftPrefixes = COPYLEFT_OPT_IN_FAMILIES.map((family) => `packages/${family}/`).concat(
  Array.from(
    COPYLEFT_STATIC_LIBRARIES,
    (library) => `${STATIC_LIBS_LOCK_PATH} upstream.${library}.`,
  ),
)

function policyFor(entry: string): LicensePolicy {
  return copyleftPrefixes.some((prefix) => entry.startsWith(prefix))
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

const lockPaths = Array.from(
  new Bun.Glob(SOURCE_LOCK_PATTERN).scanSync({ cwd: repositoryRoot }),
).filter((path) => !path.split(sep).includes("node_modules"))
lockPaths.sort()

function checkLicense(lockPath: string, { field, expression }: LicenseEntry): void {
  // Blender's combined expression loses which component each license belongs to.
  if (lockPath === "packages/blender/sources.lock.json" && field === "spdxClosure") {
    expect(expression).toBe(blenderLicenseClosure(repositoryRoot).effectiveSpdx)
    return
  }
  const entry = `${lockPath} ${field}`
  const upstream = lockPath === STATIC_LIBS_LOCK_PATH ? field.split(".")[1] : undefined
  evaluateSpdxExpression(normalizeUpstreamLicenseLabel(expression), policyFor(entry), entry, {
    upstream,
  })
}

describe("the licenses in sources.lock.json", () => {
  test.each(lockPaths)("%s are permitted", (lockPath) => {
    const lock: unknown = JSON.parse(readFileSync(resolve(repositoryRoot, lockPath), "utf8"))
    const entries = licenseEntries(lock, "")
    expect(entries.length === 0).toBe(LOCKS_WITHOUT_LICENSES.has(lockPath))
    for (const entry of entries) checkLicense(lockPath, entry)
  })
})

test("code under MIT or NCSA is taken under MIT", () => {
  const evaluated = evaluateSpdxExpression("NCSA OR MIT", LICENSE_POLICY.PERMISSIVE)
  expect(evaluated.selectedBranches).toEqual(["MIT"])
})

test.each(["OFL-1.1", "LicenseRef-Arev-Fonts", "Bitstream-Vera"])(
  "%s requires explicit opt-in for bundled fonts",
  (id) => {
    expect(() => evaluateSpdxExpression(id, LICENSE_POLICY.PERMISSIVE)).toThrow(/disallowed/)
    expect(evaluateSpdxExpression(id, LICENSE_POLICY.COPYLEFT_OPT_IN).selectedBranches).toEqual([
      id,
    ])
  },
)

test("only the LibTIFF upstream may declare the older Berkeley grant", () => {
  const license = "BSD-4.3TAHOE"
  expect(PERMISSIVE_SPDX_ALLOWLIST.has(license)).toBe(false)
  for (const policy of Object.values(LICENSE_POLICY)) {
    const check = (upstream?: string) =>
      evaluateSpdxExpression(license, policy, "libtiff", { upstream })
    expect(check(STATIC_LIBRARY.LIBTIFF).selectedBranches).toEqual([license])
    expect(() =>
      evaluateSpdxExpression(license, policy, "crate", { crate: { name: STATIC_LIBRARY.LIBTIFF } }),
    ).toThrow(/disallowed/)
    expect(() => check(STATIC_LIBRARY.LIBPNG)).toThrow(/disallowed: BSD-4\.3TAHOE/)
    expect(() => check()).toThrow(/disallowed: BSD-4\.3TAHOE/)
  }
})

test("only the two WebPKI certificate crates may declare CDLA-Permissive-2.0", () => {
  const license = "CDLA-Permissive-2.0"
  expect(PERMISSIVE_SPDX_ALLOWLIST.has(license)).toBe(false)
  for (const policy of Object.values(LICENSE_POLICY)) {
    const check = (
      name: string,
      source: string | null = "registry+https://github.com/rust-lang/crates.io-index",
    ) => evaluateSpdxExpression(license, policy, "webpki-roots", { crate: { name, source } })
    expect(check("webpki-roots").selectedBranches).toEqual([license])
    expect(check("webpki-root-certs").selectedBranches).toEqual([license])
    expect(() => check("webpki")).toThrow(/disallowed/)
    expect(() => check("webpki-roots", null)).toThrow(/disallowed/)
    expect(() => check("webpki-roots", "git+https://example.org/roots")).toThrow(/disallowed/)
    expect(() => check("webpki-root-certs", "registry+https://example.org/index")).toThrow(
      /disallowed/,
    )
    expect(() => evaluateSpdxExpression(license, policy, "webpki-roots")).toThrow(/disallowed/)
    expect(() =>
      evaluateSpdxExpression(license, policy, "upstream", { upstream: "webpki-roots" }),
    ).toThrow(/disallowed/)
  }
})
