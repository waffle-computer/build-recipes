import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { COPYLEFT_OPT_IN_FAMILIES } from "./release-schema.ts";
import {
  evaluateSpdxExpression,
  LICENSE_POLICY,
  normalizeUpstreamLicenseLabel,
  type LicensePolicy,
} from "./program-spdx.ts";
import { COPYLEFT_STATIC_LIBRARIES, STATIC_LIBS_LOCK_PATH } from "./static-libraries.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");

const SOURCE_LOCK_PATTERN = "packages/**/sources.lock.json";
/** The lock fields that hold a license expression. */
const LICENSE_FIELDS: ReadonlySet<string> = new Set([
  "license",
  "spdx",
  "spdxClosure",
  "selectedFrom",
]);
/** Records the programs behavior was compared with, and names no license. */
const LOCKS_WITHOUT_LICENSES: ReadonlySet<string> = new Set([
  "packages/coreutils/sources.lock.json",
]);

type LicenseEntry = { readonly field: string; readonly expression: string };

/** Where copyleft is opted in to, as prefixes of `<lock path> <field>`. */
const copyleftPrefixes = COPYLEFT_OPT_IN_FAMILIES.map((family) => `packages/${family}/`).concat(
  Array.from(
    COPYLEFT_STATIC_LIBRARIES,
    (library) => `${STATIC_LIBS_LOCK_PATH} upstream.${library}.`,
  ),
);

function policyFor(entry: string): LicensePolicy {
  return copyleftPrefixes.some((prefix) => entry.startsWith(prefix))
    ? LICENSE_POLICY.COPYLEFT_OPT_IN
    : LICENSE_POLICY.PERMISSIVE;
}

/** Every license expression below a lock value, with the path of its field. */
function licenseEntries(value: unknown, path: string): LicenseEntry[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const field = path === "" ? key : `${path}.${key}`;
    if (!LICENSE_FIELDS.has(key)) return licenseEntries(child, field);
    if (typeof child !== "string") throw new Error(`${field} is not a license expression`);
    return [{ field, expression: child }];
  });
}

const lockPaths = Array.from(
  new Bun.Glob(SOURCE_LOCK_PATTERN).scanSync({ cwd: repositoryRoot }),
).filter((path) => !path.split(sep).includes("node_modules"));
lockPaths.sort();

describe("the licenses in sources.lock.json", () => {
  test.each(lockPaths)("%s are permitted", (lockPath) => {
    const lock: unknown = JSON.parse(readFileSync(resolve(repositoryRoot, lockPath), "utf8"));
    const entries = licenseEntries(lock, "");
    expect(entries.length === 0).toBe(LOCKS_WITHOUT_LICENSES.has(lockPath));
    for (const { field, expression } of entries) {
      const entry = `${lockPath} ${field}`;
      evaluateSpdxExpression(normalizeUpstreamLicenseLabel(expression), policyFor(entry), entry);
    }
  });
});

test("code under MIT or NCSA is taken under MIT", () => {
  const evaluated = evaluateSpdxExpression("NCSA OR MIT", LICENSE_POLICY.PERMISSIVE);
  expect(evaluated.selectedBranches).toEqual(["MIT"]);
});

test.each(["OFL-1.1", "LicenseRef-Arev-Fonts", "Bitstream-Vera"])(
  "%s requires explicit opt-in for bundled fonts",
  (id) => {
    expect(() => evaluateSpdxExpression(id, LICENSE_POLICY.PERMISSIVE)).toThrow(/disallowed/);
    expect(evaluateSpdxExpression(id, LICENSE_POLICY.COPYLEFT_OPT_IN).selectedBranches).toEqual([
      id,
    ]);
  },
);
