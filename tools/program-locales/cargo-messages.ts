import { basename, dirname } from "node:path";

const BUILD_SCRIPT_EXECUTED = "build-script-executed";

function outDirectory(line: string): string | undefined {
  if (!line.startsWith("{")) return undefined;
  const message: unknown = JSON.parse(line);
  if (!message || typeof message !== "object") return undefined;
  if (!("reason" in message) || message.reason !== BUILD_SCRIPT_EXECUTED) return undefined;
  return "out_dir" in message && typeof message.out_dir === "string" ? message.out_dir : undefined;
}

/**
 * The uucore output folders under `buildDirectory` that one Cargo run used, fresh ones included.
 * Cargo keeps the folders of earlier compiler flags and sysroots beside them, so listing
 * `buildDirectory` also finds folders that this build did not use.
 */
export function uucoreOutDirectories(messages: string, buildDirectory: string): readonly string[] {
  return messages
    .split("\n")
    .map(outDirectory)
    .filter((path) => path !== undefined)
    .filter((path) => {
      const unit = dirname(path);
      return dirname(unit) === buildDirectory && basename(unit).startsWith("uucore-");
    });
}
