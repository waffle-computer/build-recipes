import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { sourceIdentity } from "../../../tools/program-locales/patch.ts"
import { singleProgramBuilds } from "../../../tools/program-locales/prepare.ts"
import { UUCORE_VERSION, unmodifiedCoreutils } from "../../../tools/program-locales/selection.ts"
import { packageRoot } from "./build-config.ts"

const crate = resolve(packageRoot, "crates/unmodified")
const { revision } = sourceIdentity(UUCORE_VERSION.GIT)

test("every command is one line that calls uutils, and only dirname, tee and truncate have an entry for WASI", () => {
  const sources = readdirSync(resolve(crate, "src/bin"))
  assert.deepEqual(
    sources.map((name) => name.replace(/\.rs$/, "")).toSorted(),
    Array.from(unmodifiedCoreutils),
  )
  for (const name of sources.filter((source) => source.endsWith(".rs"))) {
    const text = readFileSync(resolve(crate, "src/bin", name), "utf8")
    assert.equal(text, `uucore::bin!(uu_${name.replace(/\.rs$/, "")});\n`)
  }
  const withEntry = sources.filter((source) => !source.endsWith(".rs"))
  assert.deepEqual(withEntry.toSorted(), ["dirname", "tee", "truncate"])
})

test("uutils comes from the pinned revision and nothing replaces it", () => {
  const manifest = readFileSync(resolve(crate, "Cargo.toml"), "utf8")
  const pins = Array.from(manifest.matchAll(/^(uu\w+) = \{ git = "[^"]+", rev = "(\w+)" \}$/gm))
  assert.deepEqual(
    pins.map(([, name, rev]) => [name, rev]),
    Array.from(unmodifiedCoreutils, (name) => [`uu_${name}`, revision]).concat([
      ["uucore", revision],
    ]),
  )
  const workspace = readFileSync(resolve(packageRoot, "../../Cargo.toml"), "utf8")
  assert.doesNotMatch(workspace, /uutils\/coreutils/)
})

test("a build names one command, so its catalogs are the only ones inside", () => {
  assert.deepEqual(singleProgramBuilds(["-p", "waffle-coreutils-unmodified", "--bins"], ["ln"]), [
    { program: "ln", args: ["-p", "waffle-coreutils-unmodified", "--bin", "ln"] },
  ])
})
