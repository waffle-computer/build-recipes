import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  readWasiLibcPin,
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootOutputs,
  wasiTarget,
  type WasiBuildRecipe,
  type WasiTarget,
} from "@waffle-os/runtime/tooling";

/**
 * The flags every C producer for WASI must pass: exnref setjmp/longjmp, and nothing below the stack
 * pointer. They are written out independently of the shared recipe, so that dropping one from the
 * recipe fails its tests.
 */
export const expectedCompileFlags = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
  "-Xclang",
  "-disable-red-zone",
] as const;

export const expectedSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const;

/** Clang alone owns the driver option. Cargo shares only the SjLj options. */
export const expectedCLinkFlags = Array.from<string>(expectedSjljLinkFlags).concat("--no-wasm-opt");

export function writeFixtureSdk(sdk: string): void {
  const pin = readWasiLibcPin(runtimeBuildInputs().root);
  mkdirSync(resolve(sdk, "bin"), { recursive: true });
  writeFileSync(
    resolve(sdk, "VERSION"),
    `${pin.wasiSdkBuildVersion}\nwasi-libc: ${pin.wasiSdkLibcRevision}\nllvm: ${pin.llvmRevision.slice(0, 12)}\n`,
  );
  writeFileSync(resolve(sdk, "bin/clang"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
}

export interface ReceiptedWasiRecipeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly target?: WasiTarget;
  readonly forkProfile?: "continuation";
  readonly extraLibraries?: readonly string[];
}

/**
 * Temporary wasi-sdk 35.0 + pre-receipted patched sysroot so producer route tests exercise
 * the real `wasiBuildConfiguration` and `wasiBuildEnvironment` without building wasi-libc.
 */
export function createReceiptedWasiRecipe(options: ReceiptedWasiRecipeOptions = {}) {
  const configured = process.env.RUNNER_TEMP ?? tmpdir();
  const scratchParent = existsSync(configured) ? configured : tmpdir();
  mkdirSync(scratchParent, { recursive: true });
  const root = mkdtempSync(resolve(scratchParent, "waffle-wasi-recipe-"));
  const sdk = resolve(root, "sdk");
  writeFixtureSdk(sdk);
  const recipe: WasiBuildRecipe = {
    root,
    target: options.target ?? wasiTarget,
    waffle: runtimeBuildInputs().root,
    env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, ...options.env, WASI_SDK_PATH: sdk },
  };
  const config = wasiBuildConfiguration(recipe, {
    profile: true,
    forkProfile: options.forkProfile,
  });
  for (const rel of wasiSysrootOutputs(config.target)) {
    const target = resolve(config.sysroot, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `fixture ${rel}`);
  }
  const outputsManifest = resolve(config.sysroot, "share", config.target, "sysroot-outputs.txt");
  mkdirSync(dirname(outputsManifest), { recursive: true });
  writeFileSync(outputsManifest, `${wasiSysrootOutputs(config.target).join("\n")}\n`);
  const libDir = resolve(config.sysroot, "lib", config.target);
  mkdirSync(libDir, { recursive: true });
  for (const name of options.extraLibraries ?? []) {
    writeFileSync(resolve(libDir, name), `fixture ${name}`);
  }
  writeFileSync(resolve(config.directory, "recipe.sha256"), config.identity);
  return {
    root,
    sdk,
    recipe,
    config,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
