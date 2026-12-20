import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import { FAMILY, FAMILY_PAYLOADS, type ReleasePayload } from "../release-schema.ts"
import {
  BTOP_CONFIG_MEMBER,
  BTOP_CONFIG_PATH,
  BTOP_HOME_DEFAULTS_FILENAME,
  verifyBtopHomeDefaults,
} from "./btop.ts"

export function btopPayloadFixture(repoRoot: string) {
  const stock = readFileSync(join(repoRoot, "packages", FAMILY.BTOP, BTOP_CONFIG_PATH))
  const bytes = createDeterministicTarGz([{ path: BTOP_CONFIG_MEMBER, bytes: stock, mode: 0o644 }])
  const filename = BTOP_HOME_DEFAULTS_FILENAME
  const { descriptor } = verifyBtopHomeDefaults(bytes, stock, filename)
  const payload: ReleasePayload = { ...FAMILY_PAYLOADS[FAMILY.BTOP][0]!, filename, descriptor }
  return { bytes, payload }
}
