import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FAMILY_PAYLOADS,
  STOCK_CONFIGS,
  type ConfigFamily,
  type ReleasePayload,
} from "../release-schema.ts";
import { configArchive, configFilename, verifyConfigArchive } from "./stock-config.ts";

export function configPayloadFixture(repoRoot: string, family: ConfigFamily) {
  const stock = readFileSync(join(repoRoot, "packages", family, STOCK_CONFIGS[family].source));
  const bytes = configArchive(family, stock);
  const filename = configFilename(family);
  const { descriptor } = verifyConfigArchive(family, bytes, stock, filename);
  const payload: ReleasePayload = { ...FAMILY_PAYLOADS[family][0]!, filename, descriptor };
  return { bytes, payload };
}
