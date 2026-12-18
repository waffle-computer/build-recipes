import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { compiledSourceNotices, familyUpstream } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import lock from "../sources.lock.json" with { type: "json" }

const packageDir = resolve(import.meta.dirname, "..")

function digestHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function loadCheckedText(relativePath: string, expectedDigest: string): string {
  const bytes = readFileSync(resolve(packageDir, relativePath))
  assert.equal(digestHex(bytes), expectedDigest, `Checksum mismatch for ${relativePath}`)
  return bytes.toString("utf8")
}

export function emitDashNotices(): string {
  const dash = lock.upstream.dash
  const mainLicense = loadCheckedText(dash.licensePath, dash.licenseSha256)
  const gpl2License = loadCheckedText(dash.gpl2LicensePath, dash.gpl2LicenseSha256)
  const metaLines = [
    `Source: ${dash.archive}`,
    `Archive SHA-256: ${dash.archiveSha256}`,
    `SPDX: ${dash.spdx}`,
  ]
  const sourceNoticeSections = dash.sourceNotices.map((notice) => {
    const text = loadCheckedText(notice.licensePath, notice.sha256)
    return `## dash / ${notice.sourcePath}\n\n${text}\n`
  })
  const blocks = [
    `# Third-party notices\n\nSPDX closure: ${lock.spdxClosure}\n`,
    `## ${dash.name} ${dash.version}\n\n${metaLines.join("\n")}\n\n${mainLicense}\n`,
    `## GNU General Public License Version 2 (GPL-2.0-or-later)\n\n${gpl2License}\n`,
  ].concat(sourceNoticeSections, [
    compiledSourceNotices(familyUpstream(FAMILY.DASH)),
    wasiLibcNotices(),
  ])
  const output = blocks.join("\n")
  mkdirSync(resolve(packageDir, "dist"), { recursive: true })
  writeFileSync(resolve(packageDir, "dist/THIRD_PARTY_NOTICES.txt"), output)
  return output
}

export function emitSourceLockCopy(): void {
  mkdirSync(resolve(packageDir, "dist"), { recursive: true })
  copyFileSync(
    resolve(packageDir, "sources.lock.json"),
    resolve(packageDir, "dist/dash.source.json"),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  emitDashNotices()
  emitSourceLockCopy()
}
