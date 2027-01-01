import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { rustStdNotices, wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { rustDependencyNotices } from "../../../tools/program-notices.ts"
import { keepCrateArchives } from "../../../tools/offline/crate-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { cargoMetadata, rustSdk } from "./sdk.ts"
import { crateArchives, lockfile, metadataFile, prepareSource, root } from "./source.ts"

const sdk = await rustSdk(false)
const metadata = cargoMetadata(sdk, await prepareSource())
mkdirSync(join(root, ".build"), { recursive: true })
writeFileSync(metadataFile, metadata)
const sdkLockfile = join(sdk.root, "tools/rust-sdk/ports/Cargo.lock")
keepCrateArchives(JSON.parse(metadata), [lockfile, sdkLockfile], crateArchives)
const text = [
  "# Third-party notices of xan\n",
  rustDependencyNotices(JSON.parse(metadata), [FAMILY.XAN]),
  rustStdNotices(),
  wasiLibcNotices(),
].join("\n")
mkdirSync(join(root, "dist"), { recursive: true })
writeFileSync(join(root, "dist/THIRD_PARTY_NOTICES.txt"), text)
