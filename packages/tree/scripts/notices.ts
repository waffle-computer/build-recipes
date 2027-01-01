import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { compiled, readLicense, root, upstream } from "./source.ts"

const text = [
  `## tree ${upstream.version} (${upstream.spdx})\n${upstream.archive.url}`,
  readLicense("LICENSE.tree", upstream.licenseSha256),
  "## strverscmp.c of tree, from libiberty (LGPL-2.1-or-later)",
  readLicense("LICENSE.LGPL-2.1.txt", upstream.lgplSha256),
  compiledSourceNotices(compiled),
  wasiLibcNotices(),
].join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
