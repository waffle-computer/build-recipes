import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseReleaseCatalogJson, RELEASE_SCHEMA_VERSION } from "../tools/release-schema.ts"
import { verifyAndParseCatalogBytes } from "./program-registry-consumer.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
/** The published catalog with only the first of its families. */
const OLD_CATALOG = "scripts/fixtures/programs-v0.0.44-catalog.trimmed.json"
const SCHEMA_SOURCE = "tools/release-schema.ts"
const DOCUMENTS = ["AGENTS.md", "README.md"]

test("both readers refuse the catalog of programs-v0.0.44 and name both versions", async () => {
  const bytes = readFileSync(resolve(REPO_ROOT, OLD_CATALOG))
  const { schema } = JSON.parse(bytes.toString()) as { readonly schema: string }
  expect(schema).not.toBe(RELEASE_SCHEMA_VERSION)
  const message = `Unsupported release catalog version "${schema}", this reader takes only "${RELEASE_SCHEMA_VERSION}"`

  expect(() => parseReleaseCatalogJson(bytes.toString())).toThrow(message)
  const digest = createHash("sha256").update(bytes).digest("hex")
  await expect(verifyAndParseCatalogBytes(bytes, digest)).rejects.toThrow(message)
})

test("a catalog of a later version is refused for its version, not for its fields", () => {
  const later = JSON.stringify({ schema: `${RELEASE_SCHEMA_VERSION}0`, newField: true })
  expect(() => parseReleaseCatalogJson(later)).toThrow("Unsupported release catalog version")
})

test("the version is written by hand only in its definition and two documents", () => {
  const pattern = String.raw`waffle-program-release/[0-9]\+`
  const found = execFileSync("git", ["grep", "-o", pattern, "--", `:!${OLD_CATALOG}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
  const places = Array.from(new Set(found.trim().split("\n")))
  expect(places.toSorted()).toEqual(
    DOCUMENTS.concat(SCHEMA_SOURCE).map((path) => `${path}:${RELEASE_SCHEMA_VERSION}`),
  )
})
