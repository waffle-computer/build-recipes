import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { compiled, root, upstream } from "./source.ts"

const licenses = ["GPL-3.0", "LGPL-2.1"].map((name) => {
  const text = readFileSync(join(root, `licenses/LICENSE.${name}.txt`), "utf8")
  return `## ${upstream.name} / ${name}\n\n${text}`
})
const text = [
  `## ${upstream.name} ${upstream.version} (${upstream.license})\n${upstream.archive}`,
  "GNU Awk and its DFA use GPL-3.0-or-later. The regex, getopt, locale and dynamic array sources under support/ use LGPL-2.1-or-later. MinRX and charset use BSD-2-Clause. support/random.c uses BSD-3-Clause.",
]
  .concat(licenses, [compiledSourceNotices(compiled), wasiLibcNotices()])
  .join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
