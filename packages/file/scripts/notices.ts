import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { staticLibraryNotices } from "../../../tools/static-libraries.ts"
import { compiled, root, upstream } from "./source.ts"

const text = [
  `## file ${upstream.version} (${upstream.spdx})\n${upstream.archive}\n\nThe program and its database, magic.mgc, have the license in COPYING below. Parts of both have notices of their own, which follow it.`,
]
  .concat(staticLibraryNotices(resolve(root, "../.."), FAMILY.FILE), [
    compiledSourceNotices(compiled),
    wasiLibcNotices(),
  ])
  .join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
