import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compiledSourceNotices, familyUpstream } from "../../../tools/notices/compiled-sources.ts"
import { wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { clearSourceLock, verifyClearSourceFiles } from "../../coreutils/scripts/build-clear.ts"
import { archive, compiled, root, upstream } from "./source.ts"

verifyClearSourceFiles()
const ncurses = familyUpstream(FAMILY.COREUTILS)
const text = [
  `## less ${upstream.version} (${upstream.spdx})\n${archive.url}\nArchive SHA-256: ${archive.sha256}`,
  readFileSync(join(root, "LICENSE"), "utf8"),
  compiledSourceNotices(compiled),
  `## ncurses ${clearSourceLock.upstream.version} (${clearSourceLock.license.spdx})\n${clearSourceLock.upstream.archive}`,
  readFileSync(join(ncurses.directory, clearSourceLock.license.localPath), "utf8"),
  compiledSourceNotices(ncurses),
  wasiLibcNotices(),
].join("\n\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
