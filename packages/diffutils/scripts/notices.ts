import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { compiledSourceNotices, familyUpstream } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { packageRoot, sourceLock } from "./build-config.ts"

export function generateDiffutilsNotices() {
  const license = readFileSync(resolve(packageRoot, "LICENSE.gnu"), "utf8")
  const gnulibLicenses = [
    "LICENSE.GPL-2.0.txt",
    "LICENSE.LGPL-2.0.txt",
    "LICENSE.LGPL-2.1.txt",
    "LICENSE.LGPL-3.0.txt",
  ].map((name) => {
    const text = readFileSync(resolve(packageRoot, "licenses", name), "utf8")
    return `## GNU diffutils / Gnulib ${name}\n\n${text}`
  })
  const notice = [
    "GNU diffutils 3.12",
    "Copyright (C) 1988-2025 Free Software Foundation, Inc.",
    `License: ${sourceLock.upstream.license}`,
    `Source: ${sourceLock.upstream.archive}`,
    `SHA-256: ${sourceLock.upstream.archiveSha256}`,
    "Local WASI adaptations are recorded in patches/gnu-wasi.patch.",
    "The Gnulib files under lib/ keep the license named in their own header.",
    "",
    license,
  ]
    .concat(gnulibLicenses, [
      compiledSourceNotices(familyUpstream(FAMILY.DIFFUTILS)),
      wasiLibcNotices(),
    ])
    .join("\n")
  mkdirSync(resolve(packageRoot, "dist"), { recursive: true })
  writeFileSync(resolve(packageRoot, "dist/THIRD_PARTY_NOTICES.txt"), notice)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  generateDiffutilsNotices()
}
