import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { compiled, root, upstream } from "./source.ts"

const { zlib } = upstream.bundled
const license = (file: string) => readFileSync(join(root, "licenses", file), "utf8")
const text = [
  `## ${upstream.name} ${upstream.version} (${upstream.license})\n${upstream.archive}`,
  "Each source file below names its own license.",
  license("GPL-3.0.txt"),
  "The DWARF headers grant this exception. Upstream names its file COPYING.RUNTIME but doesn't include it.",
  license("GCC-exception-3.1.txt"),
  license("GPL-2.0.txt"),
  license("LGPL-2.1.txt"),
  license("LGPL-2.0.txt"),
  "libiberty/xatexit.c has only a placeholder for Berkeley's terms. libiberty/bsearch_r.c, of the same year and owner, has their text.",
  `## ${zlib.name} ${zlib.version} (${zlib.license}), bundled with ${upstream.name}`,
  license("zlib.txt"),
  compiledSourceNotices(compiled),
  wasiLibcNotices(),
].join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
