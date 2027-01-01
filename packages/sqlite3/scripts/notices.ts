import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { compiled, root, upstream } from "./source.ts"

const { fpfmt } = upstream.bundled
const text = [
  `## ${upstream.name} ${upstream.version} (${upstream.license})\n${upstream.archive}`,
  `## ${fpfmt.name} ${fpfmt.version} (${fpfmt.license})`,
  readFileSync(join(root, "licenses/fpfmt.txt"), "utf8"),
  compiledSourceNotices(compiled),
  wasiLibcNotices(),
].join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
