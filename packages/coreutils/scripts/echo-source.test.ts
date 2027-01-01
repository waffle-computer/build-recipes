import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import provenance from "../provenance/echo.source.json" with { type: "json" }

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")

test("echo source, pin and copied upstream license are current and explicit", () => {
  const pin = "07763857f6b9a547742a994b58aef0ccd036198b"
  assert.equal(provenance.revision, pin)
  assert.equal(read("crates/echo/Cargo.toml").split(pin).length, 3)
  assert.equal(
    createHash("sha256").update(read("crates/echo/LICENSE")).digest("hex"),
    provenance.license.sha256,
  )
  assert.ok(!read("crates/echo/src/main.rs").includes("args_os"))
})
