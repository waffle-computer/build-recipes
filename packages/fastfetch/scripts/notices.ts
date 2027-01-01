import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { compiled, root, upstream } from "./source.ts"

const { yyjson } = upstream.bundled
const text = [
  `## Fastfetch ${upstream.version} (${upstream.spdx})\n${upstream.archive.url}`,
  `## yyjson ${yyjson.version} (${yyjson.spdx})`,
  compiledSourceNotices(compiled),
  wasiLibcNotices(),
].join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
