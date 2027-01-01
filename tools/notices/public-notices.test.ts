import { expect, test } from "bun:test"
import { FAMILY } from "../release-schema.ts"
import { publicBytes, publicFilename } from "./public-notices.ts"

const TAG = "programs-v0.0.99"
const SUMS = `https://packages.waffleos.dev/v1/program-releases/${TAG}/SOURCE-SHA256SUMS`

test("released notices open with the way to the source", () => {
  const notices = Buffer.from("# Third-party notices\n")
  for (const path of ["dist/THIRD_PARTY_NOTICES.txt", "dist/rg.NOTICES.txt"]) {
    expect(publicFilename(FAMILY.BASH, path)).toBe("bash-NOTICES.txt")
    const text = Buffer.from(publicBytes(FAMILY.BASH, path, notices, TAG)).toString()
    expect(text).toStartWith("# Source code\n")
    expect(text).toContain("bash-source-<SHA-256>.tar.gz")
    expect(text).toContain(`\n${SUMS}\n`)
    expect(text).toEndWith("\n\n# Third-party notices\n")
  }
})

test("every other released file keeps its bytes and its name", () => {
  const wasm = Buffer.from([0, 1, 2])
  expect(publicFilename(FAMILY.BASH, "dist/bash.wasm")).toBe("bash.wasm")
  expect(publicBytes(FAMILY.BASH, "dist/bash.wasm", wasm, TAG)).toBe(wasm)
})
