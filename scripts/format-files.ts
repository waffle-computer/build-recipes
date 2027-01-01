import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const REPOSITORY = resolve(import.meta.dirname, "..");

/** Lay out generated files the way `bun run format` would, so regenerating them leaves no diff. */
export function formatFiles(paths: readonly string[]): void {
  execFileSync(resolve(REPOSITORY, "node_modules/.bin/standards"), ["oxfmt"].concat(paths), {
    cwd: REPOSITORY,
    stdio: ["ignore", "ignore", "inherit"],
  });
}
