import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootCommand,
  wasiTarget,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/** Compiles one C test program against the pinned WASI sysroot. */
export function compileTestGuest(source: string, output: string): void {
  const recipe: WasiBuildRecipe = {
    root: REPO_ROOT,
    target: wasiTarget,
    waffle: runtimeBuildInputs().root,
  };
  const config = wasiBuildConfiguration(recipe, { profile: true });
  const [sysrootCmd, sysrootArgs] = wasiSysrootCommand(recipe);
  execFileSync(sysrootCmd, sysrootArgs, { cwd: REPO_ROOT, stdio: "inherit" });
  const args = [
    `--target=${config.target}`,
    `--sysroot=${config.sysroot}`,
    "-O2",
    "-Wl,--max-memory=268435456",
    source,
    "-o",
    output,
  ].concat(config.cFlags, config.cLinkFlags);
  execFileSync(config.linker, args, { stdio: "inherit" });
}
