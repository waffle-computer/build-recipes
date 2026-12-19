import assert from "node:assert/strict"
import { test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import {
  BLENDER_INSTALL,
  installedSitePackages,
  installPythonPackages,
  writeNotices,
} from "../scripts/install.ts"
import { wheelNotices } from "../scripts/licenses.ts"
import { readBlenderLock, workRoot, type PythonPackage } from "../scripts/lock.ts"

const WHEELS = [
  "attrs",
  "cattrs",
  "certifi",
  "charset-normalizer",
  "idna",
  "requests",
  "typing-extensions",
  "urllib3",
]

function checkSection(notices: string, wheel: PythonPackage, site: string) {
  const { name, version, archive, spdx, licenses } = wheel
  for (const { path, sha256 } of licenses) {
    const heading = `## ${name} ${version} / ${path}\n\n`
    const parts = notices.split(heading)
    assert.equal(parts.length, 2, path)
    const header = `Wheel: ${archive.url}\nWheel SHA-256: ${archive.sha256}\nSPDX: ${spdx}\nLicense SHA-256: ${sha256}\n\n`
    assert.ok(parts[1]!.startsWith(header), path)
    const original = readFileSync(join(site, path))
    const body = Buffer.from(parts[1]!.slice(header.length)).subarray(0, original.length)
    assert.equal(sha256Hex(body), sha256, path)
    assert.deepEqual(body, original)
  }
}

test("installed notices bind every wheel to its original license path and exact text", async () => {
  mkdirSync(workRoot, { recursive: true })
  const stage = mkdtempSync(join(workRoot, "wheel-test-"))
  const site = installedSitePackages(stage)
  try {
    const { pythonPackages } = readBlenderLock()
    assert.deepEqual(
      pythonPackages.map(({ name }) => name),
      WHEELS,
    )
    await installPythonPackages(site, process.env)
    await writeNotices(stage, [])
    const notices = readFileSync(join(stage, BLENDER_INSTALL.notices), "utf8")
    for (const wheel of pythonPackages) {
      checkSection(notices, wheel, site)
      const path = join(site, wheel.licenses[0]!.path)
      const text = readFileSync(path, "utf8")
      const start = notices.lastIndexOf(text)
      const without = notices.slice(0, start) + notices.slice(start + text.length)
      assert.throws(() => checkSection(without, wheel, site))
      const changed = notices.slice(0, start) + "!" + notices.slice(start + 1)
      assert.throws(() => checkSection(changed, wheel, site))
      writeFileSync(path, text + "!")
      assert.throws(() => wheelNotices(site), /digest mismatch/)
      rmSync(path)
      assert.throws(() => wheelNotices(site), /ENOENT/)
      writeFileSync(path, text)
    }
    assert.ok(notices.endsWith(wheelNotices(site)))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}, 600_000)
