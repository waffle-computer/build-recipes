import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { GENERATED_DIRECTORY, STDLIB_DIRECTORY } from "../src/stdlib-tar.ts"
import { producerFixture } from "../tests/stdlib-fixture.ts"
import { qualifyExistingPythonArtifact } from "./build-python.ts"
import { verifyPythonReceipt } from "./stage-assets.ts"
import { PRUNED_STDLIB_SUBTREES, pythonFileCount } from "./stdlib.ts"

const ORDINARY_RETAINED_FILE = `${STDLIB_DIRECTORY}/unittest/loader.py`
const REQUIRED_RETAINED_SAMPLES: readonly string[] = [
  `${STDLIB_DIRECTORY}/unittest/__init__.py`,
  `${STDLIB_DIRECTORY}/ensurepip/__init__.py`,
  `${STDLIB_DIRECTORY}/zoneinfo/__init__.py`,
]

test("staging requires an accepted receipt and exact shared command-cwd provenance", async () => {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, "receipt-test-"))
  const put = (source: unknown) => {
    const bytes = JSON.stringify(source)
    writeFileSync(resolve(root, "python-build.json"), bytes)
    return createHash("sha256").update(bytes).digest("hex")
  }
  try {
    const receipt = {
      ...producerFixture(root, Uint8Array.of(1)),
      waffle: "original-producer-runtime",
    }
    const accepted = put(receipt)
    assert.equal(verifyPythonReceipt(root, accepted).waffle, "original-producer-runtime")
    assert.throws(() => verifyPythonReceipt(root, "0".repeat(64)), /receipt SHA-256/)
    const legacyPatch = put({
      ...receipt,
      sourcePatch: { path: "patches/cpython-wasi-cwd.patch", sha256: "wrong" },
    })
    assert.throws(() => verifyPythonReceipt(root, legacyPatch), /Legacy CPython PWD startup patch/)
    const modifiedSource = put({
      ...receipt,
      appliedPatches: [{ path: "patches/extra.patch" }],
    })
    assert.throws(() => verifyPythonReceipt(root, modifiedSource), /Pinned CPython source patches/)
    const wrongCwd = put({ ...receipt, profile: "none" })
    assert.throws(() => verifyPythonReceipt(root, wrongCwd), /libc profile/)
    for (const assets of [
      { ...receipt.assets, extra: "invalid" },
      { "python.wasm": receipt.assets["python.wasm"] },
    ]) {
      const hash = put({ ...receipt, assets })
      assert.throws(() => verifyPythonReceipt(root, hash), /asset set/)
      await assert.rejects(
        qualifyExistingPythonArtifact({
          artifact: root,
          evidence: resolve(root, "evidence.json"),
        }),
        /asset set/,
      )
    }
    assert.equal(receipt.payloadFiles, pythonFileCount)
    const wrongCount = put({ ...receipt, payloadFiles: receipt.payloadFiles - 1 })
    assert.throws(() => verifyPythonReceipt(root, wrongCount), /Selected CPython stdlib payload/)

    // Same-count substitutions must be rejected even when payloadFiles equals pythonFileCount.
    const cache = `${GENERATED_DIRECTORY}/__pycache__/stale.pyc`
    const substitutedGenerated = producerFixture(
      root,
      Uint8Array.of(1),
      false,
      { [cache]: "stale" },
      [ORDINARY_RETAINED_FILE],
    )
    assert.equal(substitutedGenerated.payloadFiles, receipt.payloadFiles)
    assert.throws(
      () => verifyPythonReceipt(root, put(substitutedGenerated)),
      /generated Python files/,
    )

    const swappedModule = producerFixture(
      root,
      Uint8Array.of(1),
      false,
      { [`${STDLIB_DIRECTORY}/unittest/decoyx.py`]: "# decoy\n" },
      [ORDINARY_RETAINED_FILE],
    )
    assert.equal(swappedModule.payloadFiles, receipt.payloadFiles)
    assert.throws(
      () => verifyPythonReceipt(root, put(swappedModule)),
      /Selected CPython stdlib path inventory mismatch/,
    )

    const libCache = producerFixture(
      root,
      Uint8Array.of(1),
      false,
      { [`${STDLIB_DIRECTORY}/__pycache__/stale.pyc`]: "stale" },
      [ORDINARY_RETAINED_FILE],
    )
    assert.equal(libCache.payloadFiles, receipt.payloadFiles)
    assert.throws(
      () => verifyPythonReceipt(root, put(libCache)),
      /Selected CPython stdlib path inventory mismatch/,
    )

    for (const subtree of PRUNED_STDLIB_SUBTREES) {
      const prunedPath = `${STDLIB_DIRECTORY}/${subtree}/decoy.py`
      const substitutedPruned = producerFixture(
        root,
        Uint8Array.of(1),
        false,
        { [prunedPath]: "# decoy\n" },
        [ORDINARY_RETAINED_FILE],
      )
      assert.equal(substitutedPruned.payloadFiles, receipt.payloadFiles)
      assert.throws(
        () => verifyPythonReceipt(root, put(substitutedPruned)),
        /Unexpected Python tar/,
      )
    }

    for (const required of REQUIRED_RETAINED_SAMPLES) {
      const missingRetained = producerFixture(
        root,
        Uint8Array.of(1),
        false,
        { [`${STDLIB_DIRECTORY}/decoy_replacement.py`]: "# decoy\n" },
        [required],
      )
      assert.equal(missingRetained.payloadFiles, receipt.payloadFiles)
      assert.throws(
        () => verifyPythonReceipt(root, put(missingRetained)),
        /Selected CPython stdlib path inventory mismatch/,
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
