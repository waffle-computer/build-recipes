import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { compiledSourceNotices } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { staticLibraryNotices } from "../../../tools/static-libraries.ts"
import { compiled, family, root, upstream } from "./source.ts"

const choices = Object.entries(upstream.selectedLicenseBranches).map(
  ([file, choice]) => `${file}: ${choice}`,
)
const notices = [
  `# ${upstream.name} ${upstream.version}`,
  upstream.archive,
  upstream.archiveSha256,
  upstream.spdx,
  readFileSync(join(root, upstream.licensePath), "utf8"),
].concat(
  choices,
  compiledSourceNotices(compiled),
  staticLibraryNotices(resolve(root, "../.."), family),
  wasiLibcNotices(),
)
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), notices.join("\n") + "\n")
