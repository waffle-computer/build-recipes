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

    // Consistent wrong version (echo claiming 0.12.0 registry pin in both selection and generated) must fail.
    writeFileSync(path, bytes)
    const wrongVersionKeys = selectCatalogs("echo", "0.12.0")
    const wrongVersionSource = wrongVersionKeys
      .map((key) => `        "${key}" => Some("catalog"),\n`)
      .join("")
    writeFileSync(
      `${path}.locales.json`,
      JSON.stringify({
        program: "echo",
        selection: JSON.stringify(validSelection("echo", "0.12.0")),
        originalGuest: { sha256: sha256(bytes) },
        generated: [
          {
            version: "0.12.0",
            keys: wrongVersionKeys,
            sha256: sha256(wrongVersionSource),
            source: wrongVersionSource,
          },
        ],
      }),
    )
    assert.throws(() => readProgramLocaleProof(path, "echo"), /must use pinned uucore 0\.13\.0/)

    // Upstream-only programs (echo, xargs) claiming an owned source must fail even with matching revision.
    const echoOwnedSelection = {
      ...baseSelection,
      ownedSource: {
        directory: "/fake/owned",
        revision: sourceIdentity("0.13.0").revision,
        receiptSha256: "b".repeat(64),
      },
      sources: [{ ...baseSelection.sources[0]!, source: null }],
    }
    writeFileSync(
      `${path}.locales.json`,
      JSON.stringify({
        program: "echo",
        selection: JSON.stringify(echoOwnedSelection),
        originalGuest: { sha256: sha256(bytes) },
        generated: [{ version: "0.13.0", keys, sha256: sha256(source), source }],
      }),
    )
    assert.throws(() => readProgramLocaleProof(path, "echo"), /must not use an owned source/)

    // Owned-source programs (md5sum) claiming ownedSource: null must fail.
    const md5Path = resolve(directory, "md5sum.wasm")
    writeFileSync(md5Path, bytes)
    const md5Keys = selectCatalogs("md5sum", "0.13.0")
    const md5Source = md5Keys.map((key) => `        "${key}" => Some("catalog"),\n`).join("")
    writeFileSync(
      `${md5Path}.locales.json`,
      JSON.stringify({
        program: "md5sum",
        selection: JSON.stringify(validSelection("md5sum", "0.13.0")),
        originalGuest: { sha256: sha256(bytes) },
        generated: [
          { version: "0.13.0", keys: md5Keys, sha256: sha256(md5Source), source: md5Source },
        ],
      }),
    )
    assert.throws(() => readProgramLocaleProof(md5Path, "md5sum"), /must use an owned source/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
