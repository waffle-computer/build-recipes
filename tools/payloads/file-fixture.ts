import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import { FAMILY, FILE_MAGIC, payloadFilename, type ReleasePayload } from "../release-schema.ts"
import { describePayloadArchive } from "./archive.ts"

/** The real database is built with the package, so tests without a build archive a few bytes. */
export function filePayloadFixture() {
  const filename = payloadFilename(FAMILY.FILE, FILE_MAGIC.name)
  const bytes = createDeterministicTarGz([
    { path: "magic.mgc", bytes: Buffer.from("magic\n"), mode: 0o644 },
  ])
  const { descriptor } = describePayloadArchive(bytes, filename)
  const payload: ReleasePayload = { ...FILE_MAGIC, filename, descriptor }
  return { bytes, payload }
}
