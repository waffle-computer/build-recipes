import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { compiled, root, upstream } from "./source.ts"

const sections = Object.values(upstream).flatMap(
  ({ name, version, license, archive, licenseFiles }) => {
    const licenses = licenseFiles.map((id) =>
      readFileSync(join(root, `licenses/LICENSE.${id}.txt`), "utf8"),
    )
    return [`## ${name} ${version} (${license})\n${archive}`].concat(licenses)
  },
)
const text = sections.concat(compiledSourceNotices(compiled), wasiLibcNotices()).join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
