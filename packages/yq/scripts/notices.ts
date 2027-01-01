import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { systemLibraryNotices } from "../../../tools/notices/library-notices.ts"
import { goModuleUrl } from "../../../tools/offline/go-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { compiled, modules, readLicense, root, separateNotices, upstream } from "./source.ts"

const text = [
  `## yq ${upstream.version} (${upstream.spdx})\n${upstream.archive.url}`,
  readLicense(),
  "## Source code of the Go modules in yq",
  "yq contains these modules without changes. Each address has the complete source code of one. For\n" +
    "github.com/hashicorp/hcl/v2 it is the source code form that the Mozilla Public License 2.0 asks for.",
  modules
    .map((module) => `${module.path} ${module.version} (${module.spdx})\n${goModuleUrl(module)}`)
    .join("\n"),
]
  .concat(separateNotices(), compiledSourceNotices(compiled), systemLibraryNotices(FAMILY.YQ))
  .join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
