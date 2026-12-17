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

export function emitBashNotices(): string {
  const bash = lock.upstream.bash
  const mainLicense = loadCheckedText(bash.licensePath, bash.licenseSha256)
  const readlineLicense = loadCheckedText(
    bash.bundledNotices.readline.licensePath,
    bash.bundledNotices.readline.sha256,
  )
  const termcapNotice = loadCheckedText(
    bash.bundledNotices.termcap.licensePath,
    bash.bundledNotices.termcap.sha256,
  )
  const builtinNotice = loadCheckedText(
    bash.bundledNotices.builtins.licensePath,
    bash.bundledNotices.builtins.sha256,
  )
  const lgplLicense = loadCheckedText(
    bash.bundledNotices.lgpl.licensePath,
    bash.bundledNotices.lgpl.sha256,
  )
  const metaLines = [
    `Source: ${bash.archive}`,
    `Archive SHA-256: ${bash.archiveSha256}`,
    `SPDX: ${bash.spdx}`,
  ]
  const blocks = [
    `# Third-party notices\n\nSPDX closure: ${lock.spdxClosure}\n`,
    `## ${bash.name} ${bash.version}\n\n${metaLines.join("\n")}\n\n${mainLicense}\n`,
    `## GNU Bash / ${bash.bundledNotices.readline.sourcePath} (bundled Readline)\n\n${readlineLicense}\n`,
    `## GNU Bash / ${bash.bundledNotices.termcap.sourcePaths.join(", ")} (bundled termcap)\n\n${termcapNotice}\n`,
    `## GNU Bash / ${bash.bundledNotices.builtins.sourcePaths.join(", ")} (builtin templates)\n\n${builtinNotice}\n`,
    `## GNU Bash / ${bash.bundledNotices.lgpl.sourcePaths.join(", ")} (GNU LGPL 2.1)\n\n${lgplLicense}\n`,
    compiledSourceNotices(familyUpstream(FAMILY.BASH)),
    wasiLibcNotices(),
  ]
  const output = blocks.join("\n")
  mkdirSync(resolve(packageDir, "dist"), { recursive: true })
  writeFileSync(resolve(packageDir, "dist/THIRD_PARTY_NOTICES.txt"), output)
  return output
}

export function emitSourceLockCopy(): void {
  mkdirSync(resolve(packageDir, "dist"), { recursive: true })
  copyFileSync(
    resolve(packageDir, "sources.lock.json"),
    resolve(packageDir, "dist/bash.source.json"),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  emitBashNotices()
  emitSourceLockCopy()
}
