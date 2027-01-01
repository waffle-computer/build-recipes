import { execFileSync, type ExecFileSyncOptions } from "node:child_process"
import { join } from "node:path"

/** The host's program compiles the database that Waffle's reads, so both name the same folder. */
const COMMON_OPTIONS = [
  "--disable-shared",
  "--enable-static",
  "--disable-dependency-tracking",
  "--datadir=/usr/share",
  // Linux sandboxes.
  "--disable-libseccomp",
  "--disable-landlock",
  // For these formats `-z` starts xz, zstd, lzip or lrzip, as upstream does without the libraries.
  "--disable-xzlib",
  "--disable-zstdlib",
  "--disable-lzlib",
  "--disable-lrziplib",
]
const PARALLELISM = 4

/** Configures the source in a build folder of its own. The function returned runs `make` there. */
export function configure(
  source: string,
  build: string,
  options: readonly string[],
  env: NodeJS.ProcessEnv,
) {
  const run: ExecFileSyncOptions = { cwd: build, env, stdio: ["ignore", "inherit", "inherit"] }
  execFileSync(join(source, "configure"), COMMON_OPTIONS.concat(options), run)
  return (folder: string, args: readonly string[]) =>
    execFileSync("make", [`-j${PARALLELISM}`, "-C", folder].concat(args), run)
}
