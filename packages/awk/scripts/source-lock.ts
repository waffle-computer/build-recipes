import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { packageRoot } from "./build-config.ts"

const lock: unknown = JSON.parse(readFileSync(resolve(packageRoot, "sources.lock.json"), "utf8"))
assert.ok(lock && typeof lock === "object" && "upstream" in lock)
const upstream = lock.upstream
assert.ok(upstream && typeof upstream === "object")
assert.ok(
  "revision" in upstream &&
    typeof upstream.revision === "string" &&
    /^[a-f0-9]{40}$/.test(upstream.revision),
)
assert.ok(
  "archiveSha256" in upstream &&
    typeof upstream.archiveSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(upstream.archiveSha256),
)
assert.ok(
  "licenseSha256" in upstream &&
    typeof upstream.licenseSha256 === "string" &&
    /^[a-f0-9]{64}$/.test(upstream.licenseSha256),
)
assert.ok("archive" in upstream && typeof upstream.archive === "string")
assert.equal(
  upstream.archive,
  `https://codeload.github.com/onetrueawk/awk/tar.gz/${upstream.revision}`,
)

function parseRune(value: object) {
  assert.ok("bundled" in value && value.bundled && typeof value.bundled === "object")
  assert.ok("plan9port-rune" in value.bundled)
  const rune = value.bundled["plan9port-rune"]
  assert.ok(rune && typeof rune === "object")
  assert.ok("name" in rune && typeof rune.name === "string")
  assert.ok("version" in rune && typeof rune.version === "string")
  assert.ok("licensePath" in rune && typeof rune.licensePath === "string")
  assert.ok("licenseSha256" in rune && typeof rune.licenseSha256 === "string")
  return {
    name: rune.name,
    version: rune.version,
    licensePath: rune.licensePath,
    licenseSha256: rune.licenseSha256,
  }
}

export const sourceLock = {
  upstream: {
    revision: upstream.revision,
    archive: upstream.archive,
    archiveSha256: upstream.archiveSha256,
    licenseSha256: upstream.licenseSha256,
    /** The rune.c of Plan 9 from User Space, which run.c's `runetochar` is adapted from. */
    rune: parseRune(upstream),
  },
}
