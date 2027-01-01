import assert from "node:assert/strict";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const RAW_ONLY = "--raw-only";

export function parseRawOnlyArgs(argv: readonly string[]) {
  if (argv[0] !== RAW_ONLY) return undefined;
  const { values } = parseArgs({
    args: argv.slice(1),
    options: {
      out: { type: "string" },
      sysroot: { type: "string" },
    },
  });
  assert.ok(values.out && values.out.trim(), "Missing --out <path> for --raw-only");
  const outputPath = resolve(values.out);
  if (values.sysroot === undefined) return { outputPath };
  assert.ok(values.sysroot.trim(), "Missing --sysroot <path> for --raw-only");
  return { outputPath, sysroot: resolve(values.sysroot) };
}
