import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { rustSdkStdNotices, wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { rustDependencyNotices } from "../../../tools/program-notices.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { keepRustSources, rustSdk } from "../../../tools/offline/rust-sdk.ts"
import { crateArchives, metadataFile, prepareSource, root } from "./source.ts"

const source = await prepareSource()
const sdk = await rustSdk(source, false)
const metadata = keepRustSources(sdk, source, crateArchives)
mkdirSync(dirname(metadataFile), { recursive: true })
writeFileSync(metadataFile, JSON.stringify(metadata))
const text = [
  "# Third-party notices of xan\n",
  rustDependencyNotices(metadata, [FAMILY.XAN]),
  rustSdkStdNotices(),
  wasiLibcNotices(),
].join("\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
