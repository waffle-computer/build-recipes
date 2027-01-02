import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { sha256Hex } from "../../../../tools/runtime-bootstrap.ts"

export function checkDigest(path: string, expected: string) {
  assert.equal(sha256Hex(readFileSync(path)), expected, path)
}
