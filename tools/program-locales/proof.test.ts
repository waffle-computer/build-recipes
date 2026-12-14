import assert from "node:assert/strict"
import { test } from "bun:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { tmpdir } from "node:os"
import { programLocaleImplementation, readProgramLocaleProof } from "./prepare.ts"
import { sha256, sourceIdentity } from "./patch.ts"
import { selectCatalogs } from "./selection.ts"

function validSelection(program: string, version: string) {
  const identity = sourceIdentity(version)
  const keys = selectCatalogs(program, version)
  return {
    program,
    policy: "utility-and-common-English-only",
    implementation: programLocaleImplementation(),
    ownedSource: null,
    sources: [
      {
        version,
        source: identity.source,
        buildScript: "/fixture/uucore/build.rs",
        buildScriptSha256: identity.buildScriptSha256,
        patchedBuildScriptSha256: "a".repeat(64),
        catalogs: keys.map((key) => {
          const entry = Object.entries(identity.catalogs).find(([name]) => name === key)
          assert.ok(entry, `Missing pinned catalog ${key}`)
          const catalog = entry[1]
          return { key, path: `/fixture/${catalog.path}`, sha256: catalog.sha256 }
        }),
      },
    ],
  }
}

test("a catalog proof cannot relabel other bytes or the wrong utility selection", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "waffle-locale-proof-"))
  try {
    const path = resolve(directory, "echo.wasm")
    const bytes = "compiler-output-fixture"
    writeFileSync(path, bytes)
    const keys = selectCatalogs("echo", "0.13.0")
    const source = keys.map((key) => `        "${key}" => Some("catalog"),\n`).join("")
    const baseSelection = validSelection("echo", "0.13.0")
    const proof: Record<string, unknown> = {
      program: "echo",
      selection: JSON.stringify(baseSelection),
      originalGuest: { sha256: sha256(bytes) },
      generated: [{ version: "0.13.0", keys, sha256: sha256(source), source }],
    }
    const writeProof = () => writeFileSync(`${path}.locales.json`, JSON.stringify(proof))
    writeProof()
    readProgramLocaleProof(path, "echo")

    // Missing selection must be rejected.
    delete proof.selection
    writeProof()
    assert.throws(() => readProgramLocaleProof(path, "echo"), /missing selection payload/)

    // Stale implementation digest must be rejected.
    proof.selection = JSON.stringify({
      ...baseSelection,
      implementation: [{ path: "tools/program-locales/prepare.ts", sha256: "0".repeat(64) }],
    })
    writeProof()
    assert.throws(() => readProgramLocaleProof(path, "echo"), /implementation differs/)

    // Wrong selection program must be rejected.
    proof.selection = JSON.stringify({ ...baseSelection, program: "ls" })
    writeProof()
    assert.throws(() => readProgramLocaleProof(path, "echo"), /selection program mismatch/)

    // Tampered pinned catalog digest in selection must be rejected.
    const badCatalogs = baseSelection.sources[0]!.catalogs.map((entry, idx) =>
      idx === 0 ? { ...entry, sha256: "f".repeat(64) } : entry,
    )
    proof.selection = JSON.stringify({
      ...baseSelection,
      sources: [{ ...baseSelection.sources[0]!, catalogs: badCatalogs }],
    })
    writeProof()
    assert.throws(() => readProgramLocaleProof(path, "echo"), /catalog digest mismatch/)

    // Restore valid selection and verify generated source / key / guest checks.
    proof.selection = JSON.stringify(baseSelection)
    const gen = (
      proof.generated as Array<{ version: string; keys: string[]; sha256: string; source: string }>
    )[0]!
    gen.source = source.replace("catalog", "relabeled")
    writeProof()
    assert.throws(() => readProgramLocaleProof(path, "echo"), /Generated locale source changed/)
    gen.source = source
    gen.keys = selectCatalogs("ls", "0.13.0")
    writeProof()
    assert.throws(() => readProgramLocaleProof(path, "echo"), /catalog selection differs/)
    gen.keys = selectCatalogs("echo", "0.13.0")
    writeProof()
    writeFileSync(path, "other bytes")
    assert.throws(() => readProgramLocaleProof(path, "echo"), /producer bytes differ/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
